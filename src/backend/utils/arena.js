/**
 * @fileoverview LMArena 页面交互辅助（新版 Chat / Tiptap 与旧版 Direct）
 */

import { sleep } from '../engine/utils.js';

// 新版 textarea 是隐藏的 reCAPTCHA 字段，不能再用裸 textarea 定位提示词。
export const ARENA_INPUT_SELECTOR = '.tiptap[contenteditable="true"]:visible, [contenteditable="true"][role="textbox"]:visible, textarea:not([name="g-recaptcha-response"]):visible';
export const ARENA_SUBMIT_SELECTOR = 'button[type="submit"]:visible';

const SEARCH_SELECTOR = 'input[placeholder="Search models"]:visible, input[placeholder="搜索模型"]:visible';
const PICKER_SELECTOR = 'button[data-perf-target="model_picker"]:visible, button[aria-label="Model"]:visible';

function normalizeName(text) {
    return String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function matchesModel(text, targets) {
    const name = normalizeName(text);
    // 允许平台附加别名/能力说明，但不能把 gpt-5 匹配为 gpt-5-high。
    return targets.some(target => name === target || name.startsWith(`${target} (`) || name.startsWith(`${target} [`));
}

function modelTrigger(page) {
    return page.locator(PICKER_SELECTOR).first();
}

async function openPicker(page) {
    let trigger = modelTrigger(page);
    if (await trigger.count() === 0) {
        // 旧版页面兼容；新版不再依赖 Direct 按钮及其兄弟节点。
        trigger = page.locator('button:has-text("Direct")').locator('xpath=following-sibling::div[1]').first();
    }
    if (await trigger.count() === 0) throw new Error('未找到模型选择入口');
    await trigger.click();
    const searchInput = page.locator(SEARCH_SELECTOR).first();
    await searchInput.waitFor({ state: 'visible', timeout: 8000 });
    return { trigger, searchInput };
}

/**
 * 选择且校验一个模型，避免新版默认 Max 与目标模型组成双模型请求。
 * @param {import('playwright-core').Page} page
 * @param {{modelId: string, searchText?: string, kind?: 'text'|'image'|'search'}} options
 * @returns {Promise<{selected: string}>}
 */
export async function selectArenaModel(page, { modelId, searchText, kind = 'text' }) {
    const queries = [...new Set([searchText, modelId].filter(Boolean))];
    const targets = queries.map(normalizeName);
    if (!targets.length) throw new Error('模型选择失败：未提供模型名称');

    let { trigger, searchInput } = await openPicker(page);
    let picker = page.locator('[role="dialog"]:visible').filter({ has: page.locator(SEARCH_SELECTOR) }).last();
    if (await picker.count() > 0) {
        const clear = picker.getByRole('button', { name: /^(Deselect all|取消全选|清除全部)$/ });
        if (await clear.count() > 0) {
            // 旧入口的新页面在移除最后一个模型时会跳到 /chat，并重建弹层。
            const redirectsToChat = /^\/(text|image|search)\/direct\/?$/.test(new URL(page.url()).pathname);
            await clear.click();
            if (redirectsToChat) {
                // 不同页面版本可能保留弹层；路由变化是可选的，不能作为成功前提。
                await page.waitForURL(url => url.pathname === '/chat', { timeout: 1500 }).catch(error => {
                    if (error.name !== 'TimeoutError') throw error;
                });
            }
            if (!await searchInput.isVisible()) {
                ({ trigger, searchInput } = await openPicker(page));
            }
            picker = page.locator('[role="dialog"]:visible').filter({ has: page.locator(SEARCH_SELECTOR) }).last();
        }
        // 清空可能重置为 Auto / Text，必须显式选择对应类别（尤其 Max-Image）。
        const tabName = { text: 'Text', image: 'Image', search: 'Search' }[kind];
        const tab = picker.getByRole('button', { name: tabName, exact: true });
        if (await tab.count() > 0) await tab.click();
    }

    const scope = await picker.count() > 0 ? picker : page;
    const options = scope.locator('[data-model-id]:visible, [role="option"]:visible');
    let matched;
    for (const query of queries) {
        await searchInput.fill(query);
        const deadline = Date.now() + 2500;
        do {
            // 等待 React 搜索过滤，绝不把唯一但不匹配的选项当作目标模型。
            await sleep(100, 150);
            for (let i = 0; i < await options.count(); i++) {
                const option = options.nth(i);
                const label = option.locator('.font-mono').first();
                const text = await label.count() > 0 ? await label.innerText() : await option.innerText();
                if (text.split('\n').some(line => matchesModel(line, targets))) {
                    matched = option;
                    break;
                }
            }
            if (matched) break;
        } while (Date.now() < deadline);
        if (matched) break;
    }

    if (!matched) throw new Error(`模型选择失败：未找到 "${searchText || modelId}" 的选项`);
    if (await matched.isDisabled() || await matched.getAttribute('aria-disabled') === 'true') {
        throw new Error(`模型选择失败："${searchText || modelId}" 当前不可用（可能需要登录或订阅）`);
    }
    await matched.click();
    // 桌面弹层可能保留打开状态，Escape 只关闭弹层，不改变选择。
    if (await searchInput.isVisible()) await page.keyboard.press('Escape');

    let selected = '';
    const deadline = Date.now() + 3000;
    do {
        await sleep(100, 150);
        selected = (await trigger.innerText().catch(() => '')).trim();
        if (matchesModel(selected, targets)) return { selected };
    } while (Date.now() < deadline);
    throw new Error(`模型选择未生效，当前为 "${selected}"（应只选择一个目标模型）`);
}
