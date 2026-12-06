/**
 * @fileoverview Google AI Studio 图片生成适配器
 * @description 通过 aistudio.google.com 的 Playground 使用 Nano Banana 系列模型生成图片
 */

import {
    TARGET_URL,
    runPrompt,
    extractImages,
    extractResponseText,
    syncStudioModels
} from '../utils/aistudioRpc.js';
import { normalizePageError } from '../utils/index.js';
import { logger } from '../../utils/logger.js';

/**
 * 图片模型过滤
 * @param {string} id
 * @returns {boolean}
 */
function isImageModel(id) {
    return /image|nano-banana/i.test(id);
}

/**
 * 生成图片
 * @param {object} context - 浏览器上下文 { page, client, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 参考图片路径数组
 * @param {string} modelId - 模型 ID
 * @param {object} meta - 日志元数据
 * @returns {Promise<{image?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const { page, config } = context;
    const waitTimeout = config?.backend?.pool?.waitTimeout ?? 180000;

    try {
        if (imgPaths && imgPaths.length > 0) {
            return { error: 'AI Studio 图片适配器暂不支持参考图片输入，请直接使用文字描述生成图片' };
        }

        const result = await runPrompt(page, { prompt, modelId, waitTimeout, meta });
        if (result.error) return { error: result.error };

        const images = extractImages(result.body);
        if (images.length > 0) {
            logger.info('适配器', '图片生成完成', meta);
            return { image: images[0] };
        }

        // 没有图片时，把模型返回的文字当作错误信息（常见于安全拦截或额度不足）
        const text = extractResponseText(result.body);
        return { error: text ? `模型未返回图片: ${text.slice(0, 200)}` : '模型未返回图片（可能触发了额度限制，或该模型需要付费升级）' };
    } catch (e) {
        const pageError = normalizePageError(e, meta);
        if (pageError) return pageError;
        logger.error('适配器', `生成失败: ${e.message}`, meta);
        return { error: e.message };
    }
}

/**
 * 同步图片模型
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').BrowserContext|null} browserContext
 */
async function syncModels(page, browserContext = null) {
    const models = await syncStudioModels(page, browserContext, isImageModel);
    if (!models) return null;

    return models.map(m => ({
        ...m,
        type: 'image',
        imagePolicy: 'forbidden',
        capabilities: ['image']
    }));
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'aistudio_image',
    displayName: 'Google AI Studio (图片生成)',
    description: '使用 Google AI Studio Playground 的 Nano Banana 系列模型生成图片。需要已登录的 Google 账户；免费账户不可用带 Paid 标记的付费模型。',

    getTargetUrl() {
        return TARGET_URL;
    },

    models: [
        { id: 'gemini-3.1-flash-lite-image', imagePolicy: 'forbidden', type: 'image' }
    ],

    navigationHandlers: [],

    // 动态模型同步
    syncModels,

    generate
};
