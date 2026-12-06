/**
 * @fileoverview Google AI Studio 文本生成适配器
 * @description 通过 aistudio.google.com 的 Playground 发送提示词并解析 GenerateContent 响应
 */

import {
    TARGET_URL,
    runPrompt,
    extractResponseText,
    syncStudioModels
} from '../utils/aistudioRpc.js';
import { normalizePageError } from '../utils/index.js';
import { logger } from '../../utils/logger.js';

/**
 * 文本模型过滤：排除语音、视频、图片、研究类模型
 * @param {string} id
 * @returns {boolean}
 */
function isTextModel(id) {
    return !/tts|transcribe|live|omni|lyria|robotics|decision|deep-research|antigravity|image|nano-banana/i.test(id);
}

/**
 * 生成文本
 * @param {object} context - 浏览器上下文 { page, client, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 参考图片路径数组
 * @param {string} modelId - 模型 ID
 * @param {object} meta - 日志元数据
 * @returns {Promise<{text?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 180000;

    try {
        if (imgPaths && imgPaths.length > 0) {
            return { error: 'AI Studio 适配器暂不支持图片输入，请使用 Gemini 或 LMArena 适配器' };
        }

        const result = await runPrompt(page, { prompt, modelId, waitTimeout, meta });
        if (result.error) return { error: result.error };

        const text = extractResponseText(result.body);
        if (!text) {
            return { error: '模型未返回内容（可能触发了额度限制，或该模型需要付费升级）' };
        }

        logger.info('适配器', '生成完成', meta);
        return { text };
    } catch (e) {
        const pageError = normalizePageError(e, meta);
        if (pageError) return pageError;
        logger.error('适配器', `生成失败: ${e.message}`, meta);
        return { error: e.message };
    }
}

/**
 * 同步文本模型
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').BrowserContext|null} browserContext
 */
async function syncModels(page, browserContext = null) {
    const models = await syncStudioModels(page, browserContext, isTextModel);
    if (!models) return null;

    return models.map(m => ({
        ...m,
        type: 'text',
        imagePolicy: 'forbidden',
        capabilities: ['text']
    }));
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'aistudio',
    displayName: 'Google AI Studio (文本生成)',
    description: '使用 Google AI Studio Playground 的 Gemini / Gemma 模型生成文本。需要已登录的 Google 账户；免费账户不可用带 Paid 标记的付费模型。',

    getTargetUrl() {
        return TARGET_URL;
    },

    models: [
        { id: 'gemini-4-hydrogen', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3.8-flash', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-flash-latest', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3.5-flash-lite', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-3.1-flash-lite', imagePolicy: 'forbidden', type: 'text' },
        { id: 'gemini-flash-lite-latest', imagePolicy: 'forbidden', type: 'text' }
    ],

    navigationHandlers: [],

    // 动态模型同步
    syncModels,

    generate
};
