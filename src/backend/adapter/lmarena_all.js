/**
 * @fileoverview LMArena 聚合适配器（文本 + 图片）
 * @description 同一个 Worker 同时提供 LMArena 的文本模型与图片模型，
 *              发送消息时按模型类型自动路由到对应的生成流程。
 */

import { manifest as imageManifest } from './lmarena.js';
import { manifest as textManifest } from './lmarena_text.js';
import { syncArenaModels } from '../modelSync.js';

const TARGET_URL = 'https://arena.ai/image/direct';

/** 路由模型 Max 在图片模式下的别名 */
const MAX_IMAGE_ID = 'Max-Image';

/**
 * 为路由模型 Max 增加图片模式别名
 * @description Max 是平台的路由模型，在文本/图片/代码/搜索模式下都存在。
 *              网关一次请求只能进入一种模式，因此额外暴露 Max-Image：页面里仍然选择 Max，
 *              但走图片生成流程。
 * @param {object[]} models - 模型列表
 * @returns {object[]}
 */
function addMaxImageAlias(models) {
    const maxModel = models.find(m => m.id === 'Max');
    if (!maxModel || models.some(m => m.id === MAX_IMAGE_ID)) return models;

    return [
        ...models,
        {
            ...maxModel,
            id: MAX_IMAGE_ID,
            displayName: 'Max（图片模式）',
            codeName: 'Max',
            type: 'image',
            imagePolicy: 'optional',
            capabilities: Array.from(new Set([...(maxModel.capabilities || []), 'image']))
        }
    ];
}

/**
 * 合并文本与图片的静态模型清单（同一模型以文本定义为准）
 * @returns {object[]}
 */
function buildStaticModels() {
    const byId = new Map();

    for (const model of textManifest.models) {
        byId.set(model.id, { ...model, type: 'text' });
    }
    for (const model of imageManifest.models) {
        if (!byId.has(model.id)) {
            byId.set(model.id, { ...model, type: 'image' });
        }
    }

    return addMaxImageAlias(Array.from(byId.values()));
}

/**
 * 按模型类型分发到文本/图片生成流程
 * @param {object} context - 浏览器上下文 { page, config }
 * @param {string} prompt - 提示词
 * @param {string[]} imgPaths - 图片路径数组
 * @param {string} [modelId] - 模型 ID
 * @param {object} [meta={}] - 日志元数据
 * @returns {Promise<{image?: string, text?: string, error?: string}>}
 */
async function generate(context, prompt, imgPaths, modelId, meta = {}) {
    const model = manifest.models.find(m => m.id === modelId);
    const target = model?.type === 'image' ? imageManifest : textManifest;

    return target.generate(context, prompt, imgPaths, modelId, { ...meta, modelConfig: model });
}

/**
 * 同步文本 + 图片的模型清单
 * @param {object} page - Playwright 页面
 * @returns {Promise<object[]>}
 */
async function syncModels(page) {
    const textModels = await syncArenaModels(page, { kind: 'text' });
    const imageModels = await syncArenaModels(page, { kind: 'image' });

    const byId = new Map();
    for (const model of [...textModels, ...imageModels]) {
        if (!byId.has(model.id)) byId.set(model.id, model);
    }

    return addMaxImageAlias(Array.from(byId.values()));
}

/**
 * 适配器 manifest
 */
export const manifest = {
    id: 'lmarena_all',
    displayName: 'LMArena (文本 + 图片)',
    description: '同一个 Worker 同时使用 LMArena 的文本模型与图片模型：发送消息时根据所选模型自动路由。需要已登录的 LMArena 账户，若不登录会弹出登录框且无法发送。',

    // 入口 URL（实际发送时会按模型类型自动切换）
    getTargetUrl(config, workerConfig) {
        return TARGET_URL;
    },

    // 模型列表（静态兜底，运行时会被平台同步的清单覆盖）
    models: buildStaticModels(),

    // 无需导航处理器
    navigationHandlers: [],

    // 动态模型同步：一次同步文本 + 图片清单
    syncModels,

    // 生成入口
    generate
};
