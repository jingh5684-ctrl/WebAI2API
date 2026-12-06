/**
 * @fileoverview 适配器动态模型同步
 * @description 从平台页面读取最新的模型清单（含能力元数据），缓存到 data/models_cache，
 *              同步成功后覆盖静态清单；失败时自动回退到 manifest 里的静态模型列表。
 *
 * 目前支持 LMArena 系列（lmarena / lmarena_text），适配器可通过 manifest.syncModels 接入。
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger.js';
import { registry } from './registry.js';

const CACHE_DIR = path.join(process.cwd(), 'data', 'models_cache');

/** LMArena 各榜单(arena)对应的适配器能力归属 */
const ARENA_KIND = {
    'text': 'text',
    'vision': 'text',
    'document': 'text',
    'search': 'text',
    'code': 'text',
    'image-to-code': 'text',
    'text-to-image': 'image',
    'image-edit': 'image',
    'multi-image-edit': 'image'
};

/** 正在同步的适配器，避免重复请求 */
const inFlight = new Map();

/**
 * 从模型对象推导能力标签
 * @param {object} raw - 平台返回的模型对象
 * @returns {string[]}
 */
function buildCapabilities(raw) {
    const caps = new Set();
    const input = raw?.capabilities?.inputCapabilities || {};
    const output = raw?.capabilities?.outputCapabilities || {};
    const arenas = raw?._arenas || [];

    if (output.text) caps.add('text');
    if (output.image) caps.add('image');
    if (output.search || arenas.includes('search')) caps.add('search');
    if (input.image) caps.add('vision');
    if (input.file) caps.add('file');
    if (arenas.includes('code') || arenas.includes('image-to-code') || raw?.rankByModality?.webdev != null) {
        caps.add('code');
    }

    return Array.from(caps);
}

/**
 * 推导图片输入策略
 * @param {object} raw
 * @returns {'optional'|'required'|'forbidden'}
 */
function buildImagePolicy(raw) {
    const image = raw?.capabilities?.inputCapabilities?.image;
    if (!image) return 'forbidden';
    if (typeof image === 'object' && image.requiresUpload) return 'required';
    return 'optional';
}

/**
 * 将平台模型对象转换为内部模型定义
 * @param {object} raw
 * @param {'text'|'image'} kind
 * @returns {object|null}
 */
function toModelDefinition(raw, kind) {
    const id = raw?.publicName;
    if (!id) return null;

    const displayName = raw.displayName && raw.displayName !== id ? raw.displayName : undefined;

    return {
        id,
        codeName: displayName,
        displayName: displayName || id,
        type: kind,
        imagePolicy: buildImagePolicy(raw),
        search: raw?._arenas?.includes('search') || raw?.capabilities?.outputCapabilities?.search === true,
        capabilities: buildCapabilities(raw),
        premium: raw?.premium === true
    };
}

/**
 * 从 Next.js RSC 数据中解析 initialModels（模型目录接口不可用时的兜底）
 * @param {string} html
 * @returns {object[]}
 */
function extractInitialModels(html) {
    const parts = [];
    const pushRe = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
    let match;
    while ((match = pushRe.exec(html))) {
        try {
            parts.push(JSON.parse(match[1]));
        } catch { /* 忽略无法解析的片段 */ }
    }

    const flight = parts.join('');
    const key = '"initialModels":';
    const models = [];
    let searchFrom = 0;

    while (true) {
        const keyIndex = flight.indexOf(key, searchFrom);
        if (keyIndex < 0) break;

        const start = keyIndex + key.length;
        searchFrom = start;
        if (flight[start] !== '[') continue;

        let depth = 0;
        let inString = false;
        let escaped = false;

        for (let i = start; i < flight.length; i++) {
            const ch = flight[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === '[' || ch === '{') depth++;
            else if (ch === ']' || ch === '}') {
                depth--;
                if (depth === 0) {
                    try {
                        models.push(...JSON.parse(flight.slice(start, i + 1)));
                    } catch { /* 忽略结构异常的数组 */ }
                    searchFrom = i;
                    break;
                }
            }
        }
    }

    return models;
}

/**
 * 获取平台模型原始数据：优先模型目录接口，失败时回退到页面内嵌数据
 * @param {object} page - Playwright 页面
 * @returns {Promise<{source: string, arenas?: object[], models?: object[]}|null>}
 */
async function fetchArenaRawModels(page) {
    try {
        const catalog = await page.evaluate(async () => {
            try {
                const res = await fetch('/nextjs-api/model-catalog', { cache: 'no-store' });
                if (!res.ok) return null;
                return await res.json();
            } catch {
                return null;
            }
        });

        if (Array.isArray(catalog) && catalog.length > 0) {
            return { source: 'catalog', arenas: catalog };
        }
    } catch { /* 接口不可用，继续走页面解析 */ }

    try {
        const html = await page.content();
        const models = extractInitialModels(html);
        if (models.length > 0) {
            return { source: 'initial', models };
        }
    } catch { /* 页面数据不可用 */ }

    return null;
}

/**
 * 从原始数据中筛选出指定能力归属的模型
 * @param {{source: string, arenas?: object[], models?: object[]}} raw
 * @param {'text'|'image'} kind
 * @returns {object[]}
 */
function pickModels(raw, kind) {
    const picked = [];

    if (raw.source === 'catalog') {
        // 同一模型可能同时出现在多个榜单(如 text + code)，需要合并榜单信息
        const byId = new Map();
        for (const arena of raw.arenas) {
            if (ARENA_KIND[arena?.arena] !== kind) continue;
            for (const model of arena.models || []) {
                const id = model?.publicName;
                if (!id) continue;
                if (!byId.has(id)) {
                    byId.set(id, { ...model, _arenas: [] });
                }
                byId.get(id)._arenas.push(arena.arena);
            }
        }
        return Array.from(byId.values());
    }

    for (const model of raw.models) {
        const output = model?.capabilities?.outputCapabilities || {};
        const matched = kind === 'image' ? !!output.image : (!!output.text || !!output.search);
        if (matched) picked.push(model);
    }
    return picked;
}

/**
 * 同步指定适配器的模型清单（供 manifest.syncModels 调用）
 * @param {object} page - Playwright 页面
 * @param {object} options
 * @param {'text'|'image'} options.kind - 适配器能力归属
 * @returns {Promise<object[]>} 模型定义列表
 */
export async function syncArenaModels(page, { kind }) {
    const raw = await fetchArenaRawModels(page);
    if (!raw) {
        throw new Error('未能获取 LMArena 模型数据');
    }

    const seen = new Set();
    const models = [];
    for (const item of pickModels(raw, kind)) {
        const model = toModelDefinition(item, kind);
        if (!model || seen.has(model.id)) continue;
        seen.add(model.id);
        models.push(model);
    }

    if (models.length === 0) {
        throw new Error('LMArena 模型数据中未解析到可用模型');
    }

    return models;
}

/**
 * 读取缓存文件路径
 * @param {string} adapterId
 * @returns {string}
 */
function cacheFilePath(adapterId) {
    return path.join(CACHE_DIR, `${adapterId}.json`);
}

/**
 * 写入模型缓存
 * @param {string} adapterId
 * @param {object[]} models
 * @param {string} source
 */
function saveCache(adapterId, models, source) {
    try {
        if (!fs.existsSync(CACHE_DIR)) {
            fs.mkdirSync(CACHE_DIR, { recursive: true });
        }
        const payload = {
            updatedAt: new Date().toISOString(),
            source,
            models
        };
        fs.writeFileSync(cacheFilePath(adapterId), JSON.stringify(payload, null, 2));
    } catch (e) {
        logger.warn('模型同步', `写入缓存失败: ${e.message}`);
    }
}

/**
 * 启动时加载所有适配器的模型缓存（不阻塞启动）
 */
export function loadModelCaches() {
    if (!fs.existsSync(CACHE_DIR)) return;

    let files = [];
    try {
        files = fs.readdirSync(CACHE_DIR).filter(f => f.endsWith('.json'));
    } catch (e) {
        logger.warn('模型同步', `读取缓存目录失败: ${e.message}`);
        return;
    }

    for (const file of files) {
        const adapterId = path.basename(file, '.json');
        try {
            const payload = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, file), 'utf8'));
            if (!Array.isArray(payload.models) || payload.models.length === 0) continue;
            if (registry.applyDynamicModels(adapterId, payload.models, payload)) {
                logger.info('模型同步', `[${adapterId}] 已加载模型缓存 (${payload.models.length} 个, ${payload.updatedAt || '未知时间'})`);
            }
        } catch (e) {
            logger.warn('模型同步', `加载缓存 ${file} 失败: ${e.message}`);
        }
    }
}

/**
 * 同步单个适配器的模型
 * @param {string} adapterId
 * @param {object} page
 * @returns {Promise<void>}
 */
export async function syncAdapterModels(adapterId, page, browserContext = null) {
    const adapter = registry.getAdapter(adapterId);
    if (!adapter || typeof adapter.syncModels !== 'function') return;
    if (inFlight.has(adapterId)) return inFlight.get(adapterId);

    const task = (async () => {
        try {
            const models = await adapter.syncModels(page, browserContext);
            if (!Array.isArray(models) || models.length === 0) return;

            const updatedAt = new Date().toISOString();
            registry.applyDynamicModels(adapterId, models, { source: 'dynamic', updatedAt });
            saveCache(adapterId, models, 'dynamic');
            logger.info('模型同步', `[${adapterId}] 已同步 ${models.length} 个模型`);
        } catch (e) {
            logger.warn('模型同步', `[${adapterId}] 同步失败，沿用静态模型清单: ${e.message}`);
        } finally {
            inFlight.delete(adapterId);
        }
    })();

    inFlight.set(adapterId, task);
    return task;
}

/**
 * 同步一组适配器（不阻塞调用方）
 * @param {string[]} types
 * @param {object} page
 */
export function syncModelsForTypes(types, page, browserContext = null) {
    for (const type of types) {
        syncAdapterModels(type, page, browserContext).catch(() => { });
    }
}
