/**
 * @fileoverview LMArena 文本生成适配器
 */

import {
    humanType,
    safeClick,
    pasteImages
} from '../engine/utils.js';
import {
    waitApiResponse,
    normalizePageError,
    normalizeHttpError,
    waitForInput,
    gotoWithCheck,
    isLoginWallVisible,
    selectArenaModel,
    ARENA_INPUT_SELECTOR,
    ARENA_SUBMIT_SELECTOR
} from '../utils/index.js';
import { logger } from '../../utils/logger.js';
import { syncArenaModels } from '../modelSync.js';

// --- 配置常量 ---
const TARGET_URL = 'https://arena.ai/text/direct';
const TARGET_URL_SEARCH = 'https://arena.ai/search/direct';

/**
 * 执行生图任务
 * @param {object} context - 浏览器上下文 { page, client }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组
 * @param {string} [modelId] - 指定的模型 ID (可选)
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{image?: string, text?: string, error?: string}>} 生成结果
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 120000;
    const textareaSelector = ARENA_INPUT_SELECTOR;

    // Worker 已验证，直接解析模型配置（聚合适配器可直接传入模型定义）
    const modelConfig = meta.modelConfig || manifest.models.find(m => m.id === modelId);
    const { search } = modelConfig || {};
    const targetUrl = search ? TARGET_URL_SEARCH : TARGET_URL;

    try {
        logger.info('适配器', `开启新会话... (搜索模式: ${!!search})`, meta);
        await gotoWithCheck(page, targetUrl);

        // 1. 等待输入框加载
        await waitForInput(page, textareaSelector, { click: false });

        // 1.1 未登录会弹出登录框，无法继续发送
        if (await isLoginWallVisible(page)) {
            logger.warn('适配器', '检测到 LMArena 登录弹窗，需要手动登录', meta);
            return { error: 'LMArena 需要登录：请在该 Worker 的浏览器中手动登录一次（登录态会持久保存），然后重试' };
        }

        // 2. 选择模型
        if (modelId) {
            logger.debug('适配器', `选择模型: ${modelId}`, meta);
            const searchText = modelConfig?.codeName || modelId;
            const { selected } = await selectArenaModel(page, { modelId, searchText, kind: search ? 'search' : 'text' });
            logger.info('适配器', `已选择模型: ${selected}`, meta);
        }

        // 3. 上传图片
        if (imgPaths && imgPaths.length > 0) {
            logger.info('适配器', `开始上传 ${imgPaths.length} 张图片`, meta);
            await pasteImages(page, textareaSelector, imgPaths, {}, meta);
            logger.info('适配器', '图片上传完成', meta);
        }

        // 4. 填写提示词
        await safeClick(page, textareaSelector, { bias: 'input' });
        logger.info('适配器', '输入提示词...', meta);
        await humanType(page, textareaSelector, prompt);

        // 5. 先启动 API 监听
        logger.debug('适配器', '启动 API 监听...', meta);
        const responsePromise = waitApiResponse(page, {
            urlMatch: '/nextjs-api/stream',
            method: 'POST',
            timeout: waitTimeout,
            meta
        });

        // 6. 发送提示词
        logger.info('适配器', '发送提示词...', meta);
        await safeClick(page, ARENA_SUBMIT_SELECTOR, { bias: 'button' });

        logger.info('适配器', '等待生成结果...', meta);

        // 7. 等待 API 响应
        let response;
        try {
            response = await responsePromise;
        } catch (e) {
            // 使用公共错误处理
            const pageError = normalizePageError(e, meta);
            if (pageError) return pageError;
            throw e;
        }

        // 7. 解析响应结果
        const content = await response.text();

        // 8. 检查 HTTP 错误
        const httpError = normalizeHttpError(response, content);
        if (httpError) {
            logger.error('适配器', `请求生成时返回错误: ${httpError.error}`, meta);
            return { error: `请求生成时返回错误: ${httpError.error}` };
        }

        // 9. 解析文本流
        // SSE 格式说明:
        // - a0: 回复内容（最终文本）
        // - ag: 思考过程 (thinking/reasoning) - 仅 thinking 模型有
        // - a2: 心跳 [{"type":"heartbeat"}]
        // - ad: 结束标记 {"finishReason":"stop"}
        // 示例:
        // ag:"Let me think..."
        // a0:"Hello"
        // a0:" World"
        // ad:{"finishReason":"stop"}
        let fullText = '';
        let thinkingText = '';
        const lines = content.split('\n');

        for (const line of lines) {
            if (line.startsWith('a0:')) {
                try {
                    const textPart = JSON.parse(line.substring(3));
                    fullText += textPart;
                } catch (e) {
                    logger.warn('适配器', `解析文本块失败: ${line}`, meta);
                }
            } else if (line.startsWith('ag:')) {
                // 思考过程内容
                try {
                    const thinkPart = JSON.parse(line.substring(3));
                    thinkingText += thinkPart;
                } catch (e) {
                    logger.warn('适配器', `解析思考块失败: ${line}`, meta);
                }
            }
        }

        if (fullText) {
            logger.info('适配器', `获取文本成功，长度: ${fullText.length}`, meta);
            const result = { text: fullText };
            // 如果有思考过程，添加到 reasoning 字段
            if (thinkingText.trim()) {
                logger.info('适配器', `获取思考过程，长度: ${thinkingText.length}`, meta);
                result.reasoning = thinkingText;
            }
            return result;
        } else {
            logger.warn('适配器', '未解析到有效文本内容', { ...meta, preview: content.substring(0, 150) });
            // 如果没解析到 a0，尝试直接返回原始内容防空
            return { error: '未解析到有效文本内容' };
        }

    } catch (err) {
        // 顶层错误处理
        const pageError = normalizePageError(err, meta);
        if (pageError) return pageError;

        logger.error('适配器', '生成任务失败', { ...meta, error: err.message });
        return { error: `生成任务失败: ${err.message}` };
    } finally { }
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'lmarena_text',
    displayName: 'LMArena (文本生成)',
    description: '仅 LMArena 文本生成（拆分模式）。一般直接用 lmarena_all 一个 Worker 同时覆盖文本和图片；需要单独控制文本时再使用本适配器。需要已登录的 LMArena 账户，若不登录会频繁弹出人机验证码且有速率限制。',

    // 入口 URL
    getTargetUrl(config, workerConfig) {
        return TARGET_URL;
    },

    // 模型列表
    models: [
        // --- 文本模型 ---
        { id: 'claude-sonnet-4-5-20250929', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-2.5-pro', imagePolicy: 'optional', type: 'text' },
        { id: 'claude-haiku-4-5-20251001', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3-flash', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5.2-high', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5.1', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5.2', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4.20-beta-0309-reasoning', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5.2-chat-latest', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4.20-multi-agent-beta-0309', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4.1-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3.5-max-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-sonnet-4-6', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4.1', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5.4-mini-high', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5.3-chat-latest', imagePolicy: 'forbidden', type: 'text' },
        { id: 'glm-5', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5.1-high', imagePolicy: 'optional', type: 'text' },
        { id: 'claude-sonnet-4-5-20250929-thinking-32k', imagePolicy: 'forbidden', type: 'text' },
        { id: 'ernie-5.0-0110', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mimo-v2-pro', imagePolicy: 'forbidden', type: 'text' },
        { id: 'longcat-flash-chat-2602-exp', imagePolicy: 'forbidden', type: 'text' },
        { id: 'glm-4.7', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3.1-flash-lite-preview', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3-max-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5-high', imagePolicy: 'optional', type: 'text' },
        { id: 'kimi-k2.5-instant', imagePolicy: 'optional', type: 'text' },
        { id: 'o3-2025-04-16', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4-1-fast-reasoning', imagePolicy: 'optional', type: 'text' },
        { id: 'kimi-k2-thinking-turbo', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5-chat', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3-max-2025-09-23', imagePolicy: 'forbidden', type: 'text' },
        { id: 'deepseek-v3.2', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-235b-a22b-instruct-2507', imagePolicy: 'forbidden', type: 'text' },
        { id: 'deepseek-v3.2-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'grok-4-fast-chat', imagePolicy: 'forbidden', type: 'text' },
        { id: 'kimi-k2-0905-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3.5-122b-a10b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'kimi-k2-0711-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-vl-235b-a22b-instruct', imagePolicy: 'optional', type: 'text' },
        { id: 'mistral-large-3', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-4.1-2025-04-14', imagePolicy: 'optional', type: 'text' },
        { id: 'gemini-2.5-flash', imagePolicy: 'optional', type: 'text' },
        { id: 'mistral-medium-2508', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4-0709', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4-fast-reasoning', imagePolicy: 'forbidden', type: 'text' },
        { id: 'minimax-m2.5', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3.5-27b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'minimax-m2.7', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5.4-nano-high', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3-235b-a22b-no-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-next-80b-a3b-instruct', imagePolicy: 'forbidden', type: 'text' },
        { id: 'longcat-flash-chat', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3.5-flash', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-235b-a22b-thinking-2507', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-sonnet-4-20250514-thinking-32k', imagePolicy: 'forbidden', type: 'text' },
        { id: 'hunyuan-vision-1.5-thinking', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3.5-35b-a3b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-vl-235b-a22b-thinking', imagePolicy: 'optional', type: 'text' },
        { id: 'mimo-v2-flash', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mimo-v2-flash-thinking', codeName: 'mimo-v2-flash (thinking)', imagePolicy: 'forbidden', type: 'text' },
        { id: 'step-3.5-flash', imagePolicy: 'forbidden', type: 'text' },
        { id: 'o4-mini-2025-04-16', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5-mini-high', imagePolicy: 'optional', type: 'text' },
        { id: 'claude-sonnet-4-20250514', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-coder-480b-a35b-instruct', imagePolicy: 'forbidden', type: 'text' },
        { id: 'hunyuan-t1-20250711', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-3-7-sonnet-20250219-thinking-32k', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mistral-medium-2505', imagePolicy: 'optional', type: 'text' },
        { id: 'minimax-m2.1-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-30b-a3b-instruct-2507', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-4.1-mini-2025-04-14', imagePolicy: 'optional', type: 'text' },
        { id: 'trinity-large', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-235b-a22b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-3-5-sonnet-20241022', imagePolicy: 'forbidden', type: 'text' },
        { id: 'claude-3-7-sonnet-20250219', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-next-80b-a3b-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemma-3-27b-it', imagePolicy: 'optional', type: 'text' },
        { id: 'minimax-m1', imagePolicy: 'forbidden', type: 'text' },
        { id: 'grok-3-mini-high', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-2.0-flash-001', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-3-mini-beta', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mistral-small-2506', imagePolicy: 'optional', type: 'text' },
        { id: 'intellect-3', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-oss-120b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'step-3', imagePolicy: 'optional', type: 'text' },
        { id: 'o3-mini', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mercury-2', imagePolicy: 'forbidden', type: 'text' },
        { id: 'minimax-m2', imagePolicy: 'forbidden', type: 'text' },
        { id: 'ling-flash-2.0', imagePolicy: 'forbidden', type: 'text' },
        { id: 'nova-2-lite', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-5-nano-high', imagePolicy: 'optional', type: 'text' },
        { id: 'qwq-32b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'olmo-3.1-32b-instruct', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-30b-a3b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'molmo-2-8b', imagePolicy: 'optional', type: 'text' },
        { id: 'ring-flash-2.0', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemma-3n-e4b-it', imagePolicy: 'forbidden', type: 'text' },
        { id: 'llama-3.3-70b-instruct', imagePolicy: 'forbidden', type: 'text' },
        { id: 'nvidia-nemotron-3-nano-30b-a3b-bf16', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gpt-oss-20b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mercury', imagePolicy: 'forbidden', type: 'text' },
        { id: 'olmo-3-32b-think', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mistral-small-3.1-24b-instruct-2503', imagePolicy: 'optional', type: 'text' },
        { id: 'ibm-granite-h-small', imagePolicy: 'forbidden', type: 'text' },
        { id: 'olmo-3.1-32b-think', imagePolicy: 'forbidden', type: 'text' },
        { id: 'ling-2.5-1t', imagePolicy: 'forbidden', type: 'text' },
        { id: 'ring-2.5-1t', imagePolicy: 'forbidden', type: 'text' },
        { id: 'seed-1.8', imagePolicy: 'optional', type: 'text' },
        { id: 'dola-seed-2.0-preview-vision', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4-1-fast-non-reasoning', imagePolicy: 'forbidden', type: 'text' },
        { id: 'amazon.nova-pro-v1:0', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3.6-plus', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3.5-397b-a17b', imagePolicy: 'forbidden', type: 'text' },
        { id: 'glm-5.1', imagePolicy: 'forbidden', type: 'text' },
        { id: 'trinity-large-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'mimo-v2-omni', imagePolicy: 'optional', type: 'text' },
        { id: 'kimi-k2.5', imagePolicy: 'optional', type: 'text' },
        { id: 'gpt-5-high-new-system-prompt', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3-vl-8b-thinking', imagePolicy: 'optional', type: 'text' },
        { id: 'ernie-5.0-preview-1220', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen3-vl-8b-instruct', imagePolicy: 'optional', type: 'text' },
        { id: 'glm-5v-turbo', imagePolicy: 'forbidden', type: 'text' },
        { id: 'glm-4.7-flash', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3-flash-thinking-minimal', codeName: 'gemini-3-flash (thinking-minimal)', imagePolicy: 'optional', type: 'text' },
        { id: 'mistral-small-2603', imagePolicy: 'optional', type: 'text' },
        { id: 'grok-4.20-beta1', imagePolicy: 'forbidden', type: 'text' },
        { id: 'dola-seed-2.0-preview-text', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-max-2025-09-26', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-omni-flash', imagePolicy: 'optional', type: 'text' },
        { id: 'qwen-vl-max-2025-08-13', imagePolicy: 'optional', type: 'text' },
        { id: 'minimax-m2-preview', imagePolicy: 'forbidden', type: 'text' },
        { id: 'qwen3-max-thinking', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemma-4-26b-a4b', imagePolicy: 'optional', type: 'text' },
        { id: 'gemma-4-31b', imagePolicy: 'optional', type: 'text' },

        // --- 搜索模型 ---
        { id: 'claude-sonnet-4-6-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gpt-5.2-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gemini-3-flash-grounding', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'grok-4.20-multi-agent-beta-0309', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'grok-4.20-beta1', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gpt-5.1-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'grok-4-1-fast-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gpt-5.2-search-non-reasoning', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'grok-4-fast-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'o3-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gemini-2.5-pro-grounding', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'claude-sonnet-4-5-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'grok-4-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'ppl-sonar-reasoning-pro-high', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gpt-5-search', imagePolicy: 'forbidden', type: 'text', search: true },
        { id: 'gpt-5.1-search-sp', imagePolicy: 'forbidden', type: 'text', search: true },
    ],

    // 无需导航处理器
    navigationHandlers: [],

    // 动态模型同步：从平台读取最新模型清单与能力信息（失败时沿用静态清单）
    syncModels: (page) => syncArenaModels(page, { kind: 'text' }),

    // 核心生图方法
    generate
};
