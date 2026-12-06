/**
 * @fileoverview Google AI Studio 内部 RPC 通用封装
 * @description 供文本/图片适配器共用：打开 Playground、发送提示词、解析 protobuf-JSON 响应、同步模型
 */

import {
    sleep,
    humanType,
    safeClick
} from '../engine/utils.js';
import {
    normalizeHttpError,
    waitApiResponse,
    gotoWithCheck
} from './index.js';
import { logger } from '../../utils/logger.js';

// 入口 URL
export const TARGET_URL = 'https://aistudio.google.com/prompts/new_chat';

// 输入框选择器
export const INPUT_SELECTOR = 'textarea.cdk-textarea-autosize';

// 内部 RPC 接口
export const GENERATE_API = 'MakerSuiteService/GenerateContent';
export const LIST_MODELS_API = 'MakerSuiteService/ListModels';

/**
 * 递归查找响应中的文本节点 [null, "文本", ...]
 * @param {any} value
 * @returns {any[]|null}
 */
export function findTextNode(value) {
    if (!Array.isArray(value)) return null;
    if (value[0] === null && typeof value[1] === 'string') return value;
    for (const item of value) {
        const found = findTextNode(item);
        if (found) return found;
    }
    return null;
}

/**
 * 解析 protobuf-JSON 响应，拼接正式回复文本（跳过思考过程）
 * @param {string} body
 * @returns {string}
 */
export function extractResponseText(body) {
    let data;
    try {
        data = JSON.parse(body);
    } catch {
        return '';
    }

    const chunks = Array.isArray(data?.[0]) ? data[0] : data;
    if (!Array.isArray(chunks)) return '';

    let text = '';
    for (const chunk of chunks) {
        const node = findTextNode(chunk);
        if (!node) continue;
        // 索引 12 为 1 表示这是思考过程（Thoughts）
        if (node[12] === 1) continue;
        if (typeof node[1] === 'string' && node[1]) {
            text += node[1];
        }
    }
    return text.trim();
}

/**
 * 解析 protobuf-JSON 响应中的图片（inlineData）
 * @param {string} body
 * @returns {string[]} Base64 Data URL 列表
 */
export function extractImages(body) {
    let data;
    try {
        data = JSON.parse(body);
    } catch {
        return [];
    }

    const images = [];
    const walk = (value) => {
        if (Array.isArray(value)) {
            if (typeof value[0] === 'string' && /^image\//i.test(value[0]) && typeof value[1] === 'string' && value[1].length > 100) {
                images.push(`data:${value[0]};base64,${value[1]}`);
                return;
            }
            value.forEach(walk);
        } else if (value && typeof value === 'object') {
            if (typeof value.mimeType === 'string' && /^image\//i.test(value.mimeType) && typeof value.data === 'string') {
                images.push(`data:${value.mimeType};base64,${value.data}`);
            }
        }
    };
    walk(data);
    return images;
}

/**
 * 等待一次指定接口响应（不区分 GET/POST）
 * @param {import('playwright-core').Page} page
 * @param {string} keyword
 * @param {number} timeout
 * @returns {Promise<import('playwright-core').Response|null>}
 */
export function waitOnceResponse(page, keyword, timeout = 60000) {
    return new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            page.off('response', handler);
            resolve(value);
        };
        const handler = (res) => {
            if (res.url().includes(keyword)) finish(res);
        };
        const timer = setTimeout(() => finish(null), timeout);
        page.on('response', handler);
    });
}

/**
 * 在 Playground 中发送提示词并等待 GenerateContent 响应
 * @param {import('playwright-core').Page} page
 * @param {object} options
 * @param {string} options.prompt
 * @param {string} [options.modelId]
 * @param {number} [options.waitTimeout]
 * @param {object} [options.meta]
 * @returns {Promise<{body?: string, error?: string}>}
 */
export async function runPrompt(page, { prompt, modelId, waitTimeout = 180000, meta = {} }) {
    // 每次请求通过 URL 参数切换模型并开启新会话
    const targetUrl = modelId
        ? `${TARGET_URL}?model=${encodeURIComponent(modelId)}`
        : TARGET_URL;
    logger.info('适配器', `开启新会话: ${modelId || '默认模型'}`, meta);
    await gotoWithCheck(page, targetUrl);

    // 等待输入框
    const input = page.locator(INPUT_SELECTOR).first();
    try {
        await input.waitFor({ state: 'visible', timeout: 30000 });
    } catch {
        return { error: '未找到 AI Studio 输入框（可能需要登录 Google 账户或页面结构变化）' };
    }
    await sleep(400, 800);

    // 输入提示词
    logger.info('适配器', '输入提示词...', meta);
    await safeClick(page, INPUT_SELECTOR, { bias: 'input' });
    await humanType(page, INPUT_SELECTOR, prompt);
    await sleep(300, 600);

    // 先监听 GenerateContent，再点击 Run
    logger.debug('适配器', '等待发送...', meta);
    const responsePromise = waitApiResponse(page, {
        urlMatch: GENERATE_API,
        method: 'POST',
        timeout: waitTimeout,
        meta
    });

    const runBtn = page.getByRole('button', { name: /^Run\b/ }).first();
    await runBtn.waitFor({ state: 'visible', timeout: 15000 });
    await safeClick(page, runBtn, { bias: 'button' });

    logger.info('适配器', '等待生成结果...', meta);
    const response = await responsePromise;

    const httpError = normalizeHttpError(response);
    if (httpError) {
        return { error: `API 返回错误: ${httpError.error}` };
    }

    return { body: await response.text() };
}

/**
 * 同步 AI Studio 模型清单
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').BrowserContext|null} browserContext
 * @param {function(string): boolean} keepModel - 模型过滤函数
 * @returns {Promise<object[]|null>}
 */
export async function syncStudioModels(page, browserContext, keepModel) {
    let workPage = page;
    let ownsPage = false;

    try {
        // 优先在后台标签页同步，避免干扰正在展示的 Worker 页面
        if (browserContext) {
            workPage = await browserContext.newPage();
            ownsPage = true;
        }

        const listPromise = waitOnceResponse(workPage, LIST_MODELS_API, 60000);
        await gotoWithCheck(workPage, TARGET_URL);
        const res = await listPromise;
        if (!res) return null;

        const body = await res.text();
        const parsed = JSON.parse(body);
        const raw = Array.isArray(parsed?.[0]) ? parsed[0] : [];

        // 打开模型选择器，收集「可选模型」并识别带「Paid」标记的付费模型
        const paidIds = new Set();
        const pickerIds = new Set();
        try {
            const modelBtn = workPage.locator('button').filter({ hasText: /gemini-[a-z0-9.\-]+/i }).first();
            await modelBtn.waitFor({ state: 'visible', timeout: 15000 });
            await modelBtn.click();
            await sleep(1200, 1800);
            const texts = await workPage.locator('button.content-button').allInnerTexts();
            for (const t of texts) {
                const matched = t.match(/(gemini-[a-z0-9.\-]+|gemma-[a-z0-9.\-]+)/i);
                if (!matched) continue;
                pickerIds.add(matched[1]);
                if (/\bPaid\b/.test(t)) paidIds.add(matched[1]);
            }
            await workPage.keyboard.press('Escape').catch(() => { });
        } catch {
            // 选择器识别失败不影响模型同步
        }

        const models = [];
        for (const m of raw) {
            const id = String(m?.[0] || '').replace(/^models\//, '');
            const methods = Array.isArray(m?.[7]) ? m[7] : [];
            if (!id || !methods.includes('generateContent')) continue;
            if (!/^(gemini|gemma)-/i.test(id)) continue;
            if (paidIds.has(id)) continue;
            // 只保留模型选择器里真正能选的模型（排除接口返回但当前账号不可用的项）
            if (pickerIds.size > 0 && !pickerIds.has(id)) continue;
            if (typeof keepModel === 'function' && !keepModel(id)) continue;

            const name = m?.[3] || id;
            models.push({
                id,
                codeName: name,
                displayName: name
            });
        }

        return models.length > 0 ? models : null;
    } catch {
        return null;
    } finally {
        if (ownsPage) {
            await workPage.close().catch(() => { });
            await page.bringToFront().catch(() => { });
        }
    }
}
