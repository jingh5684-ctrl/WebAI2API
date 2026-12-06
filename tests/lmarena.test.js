import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { selectArenaModel, ARENA_INPUT_SELECTOR } from '../src/backend/utils/arena.js';
import { manifest as textAdapter } from '../src/backend/adapter/lmarena_text.js';
import { manifest as imageAdapter } from '../src/backend/adapter/lmarena.js';
import { manifest as allAdapter } from '../src/backend/adapter/lmarena_all.js';
import { parseRequest } from '../src/server/api/openai/parse.js';
import { parseToolResponse } from '../src/server/api/openai/tools.js';

// Offline DOM fixture based on Arena's Chat/Tiptap picker. No real model calls.
let browser;
before(async () => {
    browser = await chromium.launch({
        headless: true,
        ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {})
    });
});
after(async () => { await browser?.close(); });

function renderFixture(settings) {
    const models = settings.models;
    let picks = ['Max'];
    let kind = location.pathname.split('/')[1];
    window.submissions = [];
    function root() {
        document.body.innerHTML = `<textarea name="g-recaptcha-response" style="display:none"></textarea>
            <form><div class="tiptap" contenteditable="true" style="min-height:60px"> </div>
            <button type="button" data-perf-target="model_picker" aria-label="Model"></button>
            <button type="submit" aria-label="Send message">Send</button></form>`;
        const trigger = document.querySelector('[data-perf-target]');
        trigger.textContent = picks.length === 1 ? picks[0] : picks.length ? '' : 'Model';
        trigger.onclick = picker;
        document.querySelector('form').onsubmit = async event => {
            event.preventDefault();
            const body = { picks, kind, prompt: document.querySelector('.tiptap').innerText.trim() };
            window.submissions.push(body);
            await fetch('/nextjs-api/stream/create-evaluation', { method: 'POST', body: JSON.stringify(body) });
        };
    }
    function picker() {
        document.querySelector('[role=dialog]')?.remove();
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        dialog.innerHTML = '<input placeholder="Search models"><button type="button">Text</button><button type="button">Image</button><button type="button">Search</button><section></section>';
        document.body.append(dialog);
        for (const button of dialog.querySelectorAll('button')) button.onclick = () => { kind = button.textContent.toLowerCase(); };
        if (picks.length) {
            const clear = document.createElement('button');
            clear.textContent = 'Deselect all';
            clear.onclick = () => {
                picks = [];
                if (settings.redirect && location.pathname !== '/chat') {
                    setTimeout(() => { history.pushState({}, '', '/chat'); kind = 'text'; root(); }, 30);
                } else picker();
            };
            dialog.prepend(clear);
        }
        const input = dialog.querySelector('input');
        function options() {
            const section = dialog.querySelector('section');
            section.innerHTML = '';
            for (const model of models.filter(m => m.name.toLowerCase().includes(input.value.toLowerCase()))) {
                const button = document.createElement('button');
                button.type = 'button';
                button.dataset.modelId = model.id || model.name;
                if (model.disabled) button.setAttribute('aria-disabled', 'true');
                const label = document.createElement('span');
                label.className = 'font-mono';
                label.textContent = model.name;
                button.append(label);
                button.onclick = () => { picks.push(model.name); dialog.remove(); root(); };
                section.append(button);
            }
        }
        input.oninput = options;
        options();
    }
    document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelector('[role=dialog]')?.remove(); });
    root();
}

async function fixture(t, settings = {}) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    t.after(() => page.close());
    const config = { models: [{ name: 'target-model' }], redirect: true, ...settings };
    await page.route('https://arena.ai/**', async route => {
        if (route.request().url().includes('/nextjs-api/stream/')) {
            await route.fulfill({ status: 200, contentType: 'text/plain; charset=utf-8', body: config.stream || 'ag:"Thinking"\na0:"Hello"\na0:"!"\nad:{"finishReason":"stop"}\n' });
        } else {
            await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<html><body><script>(${renderFixture.toString()})(${JSON.stringify(config)})</script></body></html>` });
        }
    });
    await page.goto('https://arena.ai/image/direct');
    return page;
}

test('Tiptap input excludes the hidden recaptcha textarea', async t => {
    const page = await fixture(t);
    assert.equal(await page.locator(ARENA_INPUT_SELECTOR).count(), 1);
    assert.equal(await page.locator(ARENA_INPUT_SELECTOR).evaluate(e => e.tagName), 'DIV');
});

test('clear default Max, survive /chat rerender, select exactly one image model', async t => {
    const page = await fixture(t);
    assert.deepEqual(await selectArenaModel(page, { modelId: 'target-model', kind: 'image' }), { selected: 'target-model' });
    assert.equal(new URL(page.url()).pathname, '/chat');
    await page.locator('form').evaluate(e => e.requestSubmit());
    assert.deepEqual(await page.evaluate(() => window.submissions[0].picks), ['target-model']);
    assert.equal(await page.evaluate(() => window.submissions[0].kind), 'image');
});

test('clear selections without closing the desktop picker', async t => {
    const page = await fixture(t, { redirect: false });
    assert.equal((await selectArenaModel(page, { modelId: 'target-model' })).selected, 'target-model');
});

test('similar model names are not confused', async t => {
    const page = await fixture(t, { models: [{ name: 'target-model-high' }, { name: 'target-model' }] });
    assert.equal((await selectArenaModel(page, { modelId: 'target-model' })).selected, 'target-model');
});

test('display aliases and public ids both work', async t => {
    const page = await fixture(t, { models: [{ name: 'target-model (alias) [web-search]' }] });
    assert.equal((await selectArenaModel(page, { modelId: 'target-model', searchText: 'old-display-name' })).selected, 'target-model (alias) [web-search]');
});

test('a single unrelated option is not silently selected', async t => {
    const page = await fixture(t, { models: [{ name: 'target-model-high' }] });
    await assert.rejects(selectArenaModel(page, { modelId: 'target-model' }), /未找到/);
});

test('disabled models fail clearly', async t => {
    const page = await fixture(t, { models: [{ name: 'target-model', disabled: true }] });
    await assert.rejects(selectArenaModel(page, { modelId: 'target-model' }), /当前不可用/);
});

test('old Direct trigger and role=option remain supported', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent('<button>Direct</button><div id="trigger">old-model</div><textarea></textarea>');
    await page.evaluate(() => {
        document.querySelector('#trigger').onclick = () => {
            const d = document.createElement('div');
            d.innerHTML = '<input placeholder="Search models"><div role="option">target-model</div>';
            document.body.append(d);
            d.querySelector('[role=option]').onclick = () => { document.querySelector('#trigger').textContent = 'target-model'; d.remove(); };
        };
    });
    assert.equal((await selectArenaModel(page, { modelId: 'target-model' })).selected, 'target-model');
    assert.equal(await page.locator(ARENA_INPUT_SELECTOR).count(), 1);
});

for (const search of [false, true]) {
    test(`text adapter submits one ${search ? 'search' : 'text'} model and parses text/reasoning`, async t => {
        const page = await fixture(t);
        const result = await textAdapter.generate({ page, config: {} }, 'Hi', [], 'target-model', { modelConfig: { id: 'target-model', search } });
        assert.deepEqual(result, { text: 'Hello!', reasoning: 'Thinking' });
        const submitted = await page.evaluate(() => window.submissions[0]);
        assert.deepEqual(submitted, { picks: ['target-model'], kind: search ? 'search' : 'text', prompt: 'Hi' });
    });
}

test('image adapter submits and extracts the image URL', async t => {
    const page = await fixture(t, { stream: 'a2:[{"type":"image","image":"https://example.test/result.png"}]\n' });
    const result = await imageAdapter.generate({ page, config: { backend: { adapter: { lmarena: { returnUrl: true } } } } }, 'Hi', [], 'target-model');
    assert.deepEqual(result, { image: 'https://example.test/result.png' });
    assert.equal(await page.evaluate(() => window.submissions[0].kind), 'image');
});

test('aggregate adapter keeps Max-Image alias on the image route', async t => {
    const page = await fixture(t, { models: [{ name: 'Max' }], stream: 'a2:[{"type":"image","image":"https://example.test/max.png"}]\n' });
    const original = allAdapter.models;
    t.after(() => { allAdapter.models = original; });
    allAdapter.models = [{ id: 'Max-Image', codeName: 'Max', type: 'image' }];
    const result = await allAdapter.generate({ page, config: { backend: { adapter: { lmarena: { returnUrl: true } } } } }, 'Hi', [], 'Max-Image');
    assert.deepEqual(result, { image: 'https://example.test/max.png' });
    const submitted = await page.evaluate(() => window.submissions[0]);
    assert.deepEqual(submitted.picks, ['Max']);
    assert.equal(submitted.kind, 'image');
});

test('tool prompt passes through the Arena text adapter and its response becomes a tool call', async t => {
    const model = { id: 'target-model', type: 'text', owned_by: 'internal_server', source_adapter: 'lmarena_text' };
    const parsed = await parseRequest({
        model: model.id,
        messages: [{ role: 'user', content: '查询北京天气' }],
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
        tool_choice: 'required'
    }, {
        getSupportedModels: () => ({ data: [model] }), getModelType: () => 'text', logger: { info() {} }
    });
    assert.equal(parsed.success, true);
    const reply = JSON.stringify({
        protocol: parsed.data.toolContext.protocol, content: null,
        tool_calls: [{ name: 'get_weather', arguments: { city: '北京' } }]
    });
    const split = Math.floor(reply.length / 2);
    const page = await fixture(t, {
        stream: `ag:"Tool reasoning"\na0:${JSON.stringify(reply.slice(0, split))}\na0:${JSON.stringify(reply.slice(split))}\nad:{"finishReason":"stop"}\n`
    });
    const generated = await textAdapter.generate({ page, config: {} }, parsed.data.prompt, [], model.id, { modelConfig: model });
    const result = parseToolResponse(generated, parsed.data.toolContext);
    assert.equal(result.tool_calls[0].function.name, 'get_weather');
    assert.deepEqual(JSON.parse(result.tool_calls[0].function.arguments), { city: '北京' });
    assert.equal(result.reasoning, 'Tool reasoning');
    const submitted = await page.evaluate(() => window.submissions[0]);
    assert.deepEqual(submitted.picks, ['target-model']);
    assert.ok(submitted.prompt.includes(parsed.data.toolContext.protocol));
    assert.ok(submitted.prompt.includes('get_weather'));
    assert.ok(submitted.prompt.includes('查询北京天气'));
});
