/**
 * @fileoverview 聚合适配器工厂
 * @description 将一个供应商的「图片生成」和「文本生成」两个适配器合并为一个，
 *              发送消息时按模型类型自动路由到对应的生成流程。
 */

/**
 * 创建「文本 + 图片」聚合适配器
 * @param {object} options
 * @param {string} options.id - 适配器 ID
 * @param {string} options.displayName - 显示名称
 * @param {string} options.description - 描述
 * @param {object} options.imageManifest - 图片生成适配器 manifest
 * @param {object} options.textManifest - 文本生成适配器 manifest
 * @returns {object} 聚合后的适配器 manifest
 */
export function createCombinedAdapter({ id, displayName, description, imageManifest, textManifest }) {
    // 合并模型清单：同一模型以文本定义为准
    const byId = new Map();
    for (const model of textManifest.models) {
        byId.set(model.id, { ...model, type: 'text' });
    }
    for (const model of imageManifest.models) {
        if (!byId.has(model.id)) {
            byId.set(model.id, { ...model, type: 'image' });
        }
    }
    const models = Array.from(byId.values());

    // 合并导航处理器（按函数去重）
    const handlers = new Map();
    for (const handler of [...(imageManifest.navigationHandlers || []), ...(textManifest.navigationHandlers || [])]) {
        if (typeof handler === 'function') handlers.set(handler, handler);
    }

    return {
        id,
        displayName,
        description,

        // 入口 URL（实际发送时会按模型类型自动切换）
        getTargetUrl(config, workerConfig) {
            return imageManifest.getTargetUrl(config, workerConfig);
        },

        models,

        navigationHandlers: Array.from(handlers.values()),

        /**
         * 动态同步：合并子适配器的模型清单
         * @description 任一子适配器实现了 syncModels 时自动接入；都没有实现则返回 null（保持静态清单）。
         * @param {object} page - Playwright 页面
         * @returns {Promise<object[]|null>}
         */
        async syncModels(page, browserContext = null) {
            const synced = new Map();

            for (const [subManifest, fallbackType] of [[textManifest, 'text'], [imageManifest, 'image']]) {
                if (typeof subManifest.syncModels !== 'function') continue;
                const models = await subManifest.syncModels(page, browserContext);
                for (const model of models || []) {
                    if (!model?.id || synced.has(model.id)) continue;
                    synced.set(model.id, { ...model, type: model.type || fallbackType });
                }
            }

            return synced.size > 0 ? Array.from(synced.values()) : null;
        },

        /**
         * 按模型类型分发到文本/图片生成流程
         * @param {object} context - 浏览器上下文 { page, config }
         * @param {string} prompt - 提示词
         * @param {string[]} imgPaths - 图片路径数组
         * @param {string} [modelId] - 模型 ID
         * @param {object} [meta={}] - 日志元数据
         * @returns {Promise<{image?: string, text?: string, error?: string}>}
         */
        async generate(context, prompt, imgPaths, modelId, meta = {}) {
            const model = meta.modelConfig || models.find(m => m.id === modelId);
            const target = model?.type === 'image' ? imageManifest : textManifest;

            return target.generate(context, prompt, imgPaths, modelId, { ...meta, modelConfig: model });
        }
    };
}
