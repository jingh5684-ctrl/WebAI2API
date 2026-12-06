import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { prepareToolContext, buildToolPrompt, parseToolResponse } from '../src/server/api/openai/tools.js';

// Import production modules only after isolating cwd: no real logs/stats/DB are changed.
const originalCwd = process.cwd();
const tempDir = mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'lmarena-tools-'));
process.chdir(tempDir);
const { parseRequest } = await import('../src/server/api/openai/parse.js');
const { createOpenAIRouter } = await import('../src/server/api/openai/routes.js');
const { createQueueManager } = await import('../src/server/queue.js');
const { AdapterRegistry } = await import('../src/backend/registry.js');
const { buildChatCompletion, buildChatCompletionChunk } = await import('../src/server/respond.js');
after(() => { process.chdir(originalCwd); rmSync(tempDir, { recursive: true, force: true }); });

const tools = [{ type: 'function', function: {
    name: 'get_weather', description: '查询天气',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
} }];
const user = { role: 'user', content: '北京和上海天气？' };
const model = { id: 'lmarena_all/test-model', owned_by: 'lmarena_all', type: 'text' };
const call = { id: 'call_old', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } };
const toolHistory = [user, { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: '{"temperature":23}' }];
const request = overrides => ({ model: model.id, messages: [user], tools, ...overrides });
const context = overrides => prepareToolContext(request(overrides), model);
const envelope = (ctx, calls = [{ name: 'get_weather', arguments: { city: '北京' } }], content = null) =>
    JSON.stringify({ protocol: ctx.protocol, content, tool_calls: calls });
const models = [model, { ...model, id: 'test-model' },
    { id: 'lmarena_text/test-model', owned_by: 'lmarena_text', type: 'text' },
    { id: 'other/test-model', owned_by: 'other', type: 'text' },
    { id: 'lmarena_all/image-model', owned_by: 'lmarena_all', type: 'image' }];
const options = {
    tempDir, imageLimit: 10, backendName: 'pool',
    getSupportedModels: () => ({ data: models }),
    getModelType: id => models.find(m => m.id === id)?.type,
    getImagePolicy: () => 'optional', logger: { info() {} }
};

function transcript(prompt) {
    return JSON.parse(prompt.split('Conversation in chronological order (JSON):\n')[1].split('\n\nContinue after')[0]);
}

test('ordinary chat and empty tools do not enable emulation', async () => {
    assert.equal(prepareToolContext({ messages: [user] }, model), undefined);
    assert.equal(prepareToolContext({ messages: [user], tools: [] }, model), undefined);
    const parsed = await parseRequest(request({ tools: undefined }), options);
    assert.equal(parsed.data.prompt, user.content);
    assert.equal(parsed.data.toolContext, undefined);
});

test('schemas and all ordered messages survive, including tool results after last user', async () => {
    const messages = [{ role: 'system', content: 'Be accurate' }, { role: 'developer', content: 'Do not guess' }, ...toolHistory];
    const parsed = await parseRequest(request({ messages }), options);
    assert.equal(parsed.success, true);
    assert.ok(parsed.data.prompt.includes(JSON.stringify(tools)));
    const history = transcript(parsed.data.prompt);
    assert.deepEqual(history.map(m => m.role), ['system', 'developer', 'user', 'assistant', 'tool']);
    assert.deepEqual(history[3].tool_calls, [call]);
    assert.equal(history[4].tool_call_id, call.id);
    assert.equal(history[4].content, toolHistory[2].content);
    // A continuation can omit tools, or omit the old user after context compaction.
    const finalOnly = await parseRequest(request({ tools: undefined, messages: toolHistory.slice(1) }), options);
    assert.equal(finalOnly.success, true);
    assert.equal(finalOnly.data.toolContext.choice, 'none');
});

test('tool routing is pinned to Arena while response model name remains unchanged', async () => {
    const parsed = await parseRequest(request({ model: 'test-model' }), options);
    assert.equal(parsed.data.modelId, 'lmarena_all/test-model');
    assert.equal(parsed.data.modelName, 'test-model');
    assert.equal((await parseRequest(request({ model: 'lmarena_text/test-model' }), options)).success, true);
});

for (const [label, overrides] of [
    ['non-Arena text', { model: 'other/test-model' }],
    ['image route', { model: 'lmarena_all/image-model' }],
    ['no model', { model: undefined }],
    ['tools not array', { tools: {} }],
    ['non-function tool', { tools: [{ type: 'web_search' }] }],
    ['duplicate name', { tools: [...tools, ...tools] }],
    ['invalid parameters', { tools: [{ type: 'function', function: { name: 'bad', parameters: [] } }] }],
    ['strict unsupported', { tools: [{ type: 'function', function: { ...tools[0].function, strict: true } }] }],
    ['unknown choice', { tool_choice: 'sometimes' }],
    ['unknown named tool', { tool_choice: { type: 'function', function: { name: 'undeclared' } } }],
    ['required without tools', { tools: [], tool_choice: 'required' }],
    ['invalid parallel flag', { parallel_tool_calls: 'false' }],
    ['orphan result', { messages: [user, { role: 'tool', tool_call_id: 'missing', content: 'hi' }] }],
    ['missing result', { messages: toolHistory.slice(0, 2) }],
    ['duplicate result', { messages: [...toolHistory, toolHistory[2]] }],
    ['invalid old arguments', { messages: [user, { role: 'assistant', tool_calls: [{ ...call, function: { name: 'get_weather', arguments: '{' } }] }] }]
]) {
    test(`reject request: ${label}`, async () => {
        const parsed = await parseRequest(request(overrides), options);
        assert.equal(parsed.success, false);
        assert.equal(parsed.error.code, 'INVALID_TOOLS');
    });
}

test('parallel result IDs are distinct; arguments are JSON strings and reasoning is retained', () => {
    const ctx = context();
    const result = parseToolResponse({ text: envelope(ctx, [
        { name: 'get_weather', arguments: { city: '北京' } },
        { name: 'get_weather', arguments: '{"city":"上海"}' }
    ]), reasoning: 'thinking' }, ctx);
    assert.equal(result.text, null);
    assert.equal(result.reasoning, 'thinking');
    assert.equal(result.tool_calls.length, 2);
    assert.notEqual(result.tool_calls[0].id, result.tool_calls[1].id);
    assert.equal(result.tool_calls[0].type, 'function');
    assert.deepEqual(JSON.parse(result.tool_calls[1].function.arguments), { city: '上海' });
});

test('auto, none, required and named choice support their valid response paths', () => {
    for (const tool_choice of ['auto', 'required', { type: 'function', function: { name: 'get_weather' } }]) {
        const ctx = context({ tool_choice });
        assert.equal(parseToolResponse({ text: envelope(ctx) }, ctx).tool_calls.length, 1);
    }
    for (const tool_choice of ['auto', 'none']) {
        const ctx = context({ tool_choice });
        assert.equal(parseToolResponse({ text: envelope(ctx, [], '23°C') }, ctx).text, '23°C');
        assert.equal(parseToolResponse({ text: 'Plain answer' }, ctx).text, 'Plain answer');
        assert.equal(parseToolResponse({ text: '{"ordinary":"json"}' }, ctx).text, '{"ordinary":"json"}');
    }
});

for (const [label, setup, output] of [
    ['unknown tool', {}, ctx => envelope(ctx, [{ name: 'delete_everything', arguments: {} }])],
    ['broken arguments', {}, ctx => envelope(ctx, [{ name: 'get_weather', arguments: '{bad' }])],
    ['array arguments', {}, ctx => envelope(ctx, [{ name: 'get_weather', arguments: [] }])],
    ['none forbids calls', { tool_choice: 'none' }, ctx => envelope(ctx)],
    ['required plain answer', { tool_choice: 'required' }, () => 'I cannot call tools'],
    ['required empty calls', { tool_choice: 'required' }, ctx => envelope(ctx, [], 'answer')],
    ['parallel disabled', { parallel_tool_calls: false }, ctx => envelope(ctx, [
        { name: 'get_weather', arguments: {} }, { name: 'get_weather', arguments: {} }
    ])],
    ['wrong named call', { tools: [...tools, { type: 'function', function: { name: 'other' } }], tool_choice: { type: 'function', function: { name: 'other' } } }, ctx => envelope(ctx)],
    ['wrong marker', {}, ctx => envelope({ ...ctx, protocol: 'old-request' })],
    ['truncated protocol', {}, ctx => envelope(ctx).slice(0, -2)],
    ['prose around call', {}, ctx => `Here is a tool: ${envelope(ctx)}`],
    ['empty final answer', {}, ctx => envelope(ctx, [], '')]
]) {
    test(`reject output: ${label}`, () => {
        const ctx = context(setup);
        const result = parseToolResponse({ text: output(ctx) }, ctx);
        assert.ok(result.error);
        assert.equal(result.retryable, false);
        assert.equal(result.tool_calls, undefined);
    });
}

test('single JSON fence accepted; unrequested calls and upstream errors are not parsed', () => {
    const ctx = context();
    assert.equal(parseToolResponse({ text: `\`\`\`json\n${envelope(ctx)}\n\`\`\`` }, ctx).tool_calls.length, 1);
    const unrequested = { text: envelope(ctx) };
    assert.equal(parseToolResponse(unrequested, undefined), unrequested);
    const error = { error: 'rate limited', retryable: true };
    assert.equal(parseToolResponse(error, ctx), error);
});

test('parallel history keeps association even if results arrive out of order', async () => {
    const second = { ...call, id: 'call_second' };
    const messages = [user, { role: 'assistant', content: null, tool_calls: [call, second] },
        { role: 'tool', tool_call_id: second.id, content: 'second' }, toolHistory[2]];
    const ctx = context({ messages });
    const prompt = await buildToolPrompt(messages, async text => text || '', ctx);
    assert.deepEqual(transcript(prompt).slice(2).map(m => m.tool_call_id), [second.id, call.id]);
});

test('JSON and SSE builders preserve null content, call IDs, arguments, indices and finish reason', () => {
    const json = buildChatCompletion(null, model.id, 'thinking', [call]);
    assert.equal(json.choices[0].message.content, null);
    assert.deepEqual(json.choices[0].message.tool_calls, [call]);
    assert.equal(json.choices[0].finish_reason, 'tool_calls');
    const chunk = buildChatCompletionChunk(null, model.id, 'tool_calls', 'thinking', [call]);
    assert.equal(chunk.choices[0].delta.tool_calls[0].index, 0);
    assert.equal(chunk.choices[0].delta.tool_calls[0].id, call.id);
    assert.equal(chunk.choices[0].delta.reasoning_content, 'thinking');
    assert.equal(chunk.choices[0].finish_reason, 'tool_calls');
    assert.equal(buildChatCompletion('normal', model.id).choices[0].finish_reason, 'stop');
});

test('model catalog labels static/dynamic Arena text as emulated, never native or images', () => {
    const registry = new AdapterRegistry();
    for (const id of ['lmarena_text', 'lmarena_all', 'other']) {
        registry.adapters.set(id, { models: [{ id: 'text', type: 'text' }, { id: 'image', type: 'image' }] });
    }
    assert.equal(registry.getModelsForAdapter('lmarena_all').data[0].tool_calling, 'emulated');
    assert.equal(registry.getModelsForAdapter('lmarena_all').data[1].tool_calling, undefined);
    assert.equal(registry.getModelsForAdapter('other').data[0].tool_calling, undefined);
    registry.applyDynamicModels('lmarena_text', [{ id: 'dynamic', type: 'text' }]);
    assert.equal(registry.getModelsForAdapter('lmarena_text').data[0].tool_calling, 'emulated');
});

async function serve(t, generate) {
    const queueManager = createQueueManager({ maxConcurrent: 1, queueBuffer: 10, keepaliveMode: 'comment' }, {
        initBrowser: async () => ({}), generate, config: {}
    });
    const router = createOpenAIRouter({ ...options, getModels: options.getSupportedModels, queueManager });
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        router(req, res, url.pathname.replace(/^\/v1/, ''), url).catch(error => {
            res.writeHead(500); res.end(error.message);
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    return async body => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
}

for (const stream of [false, true]) {
    test(`loopback real router + queue: two-turn tool loop (stream=${stream})`, async t => {
        let count = 0;
        const post = await serve(t, async (_ctx, prompt, paths, modelId) => {
            count++;
            assert.equal(modelId, 'lmarena_all/test-model');
            assert.deepEqual(paths, []);
            const protocol = prompt.match(/Output protocol: (webai_tools_[a-f0-9]+)/)[1];
            const messages = transcript(prompt);
            if (count === 1) return { text: envelope({ protocol }), reasoning: 'fixture thinking' };
            assert.equal(messages.at(-1).role, 'tool');
            assert.equal(messages.at(-1).content, '{"temperature":23}');
            assert.equal(messages.at(-1).tool_call_id, messages.at(-2).tool_calls[0].id);
            return { text: envelope({ protocol }, [], '北京 23°C') };
        });
        const first = await post(request({ stream }));
        assert.equal(first.status, 200);
        let message;
        if (stream) {
            const body = await first.text();
            assert.ok(body.endsWith('data: [DONE]\n\n'));
            const chunk = JSON.parse(body.split('\n').find(line => line.startsWith('data: {')).slice(6));
            assert.equal(chunk.choices[0].finish_reason, 'tool_calls');
            const delta = chunk.choices[0].delta;
            assert.equal(delta.content, null);
            assert.equal(delta.tool_calls[0].index, 0);
            message = { role: delta.role, content: delta.content, tool_calls: delta.tool_calls.map(({ index, ...value }) => value) };
        } else {
            const body = await first.json();
            assert.equal(body.choices[0].finish_reason, 'tool_calls');
            message = body.choices[0].message;
        }
        const second = await post(request({ messages: [user, message,
            { role: 'tool', tool_call_id: message.tool_calls[0].id, content: '{"temperature":23}' }], tools: undefined }));
        const final = await second.json();
        assert.equal(final.choices[0].message.content, '北京 23°C');
        assert.equal(final.choices[0].finish_reason, 'stop');
        assert.equal(count, 2);
    });
}

test('loopback invalid requests never generate; invalid model output returns 502 or SSE error', async t => {
    let count = 0;
    const post = await serve(t, async () => { count++; return { text: 'Not a required tool call' }; });
    const invalid = await post(request({ model: 'lmarena_all/image-model' }));
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.type, 'invalid_request_error');
    assert.equal(count, 0);
    const bad = await post(request({ tool_choice: 'required' }));
    assert.equal(bad.status, 502);
    assert.equal((await bad.json()).error.code, 'GENERATION_FAILED');
    const streamed = await post(request({ tool_choice: 'required', stream: true }));
    const body = await streamed.text();
    assert.match(body, /GENERATION_FAILED/);
    assert.ok(body.endsWith('data: [DONE]\n\n'));
    assert.equal(count, 2);
});

test('loopback no-tools text and image results retain existing response format', async t => {
    const post = await serve(t, async (_ctx, _prompt, _paths, modelId) => modelId.endsWith('image-model')
        ? { image: 'https://example.test/image.png' } : { text: 'normal answer', reasoning: 'normal thinking' });
    const text = await (await post(request({ tools: undefined }))).json();
    assert.equal(text.choices[0].message.content, 'normal answer');
    assert.equal(text.choices[0].message.reasoning_content, 'normal thinking');
    assert.equal(text.choices[0].message.tool_calls, undefined);
    const image = await (await post(request({ model: 'lmarena_all/image-model', tools: undefined }))).json();
    assert.equal(image.choices[0].message.content, 'https://example.test/image.png');
    assert.equal(image.choices[0].finish_reason, 'stop');
});

test('real Worker catalogs preserve Arena source through owned_by rewrite and merge deduplication', async t => {
    const { Worker } = await import('../src/backend/pool/Worker.js');
    const { registry } = await import('../src/backend/registry.js');
    const saved = new Map(registry.adapters);
    t.after(() => { registry.adapters = saved; });
    registry.adapters.clear();
    for (const id of ['lmarena_all', 'other']) {
        registry.adapters.set(id, { models: [{ id: 'test-model', type: 'text', imagePolicy: 'optional' }] });
    }
    for (const config of [
        { name: 'single', type: 'lmarena_all' },
        { name: 'merged', type: 'merge', mergeTypes: ['lmarena_all', 'other'] }
    ]) {
        const worker = new Worker({}, config);
        const catalog = worker.getModels();
        const entry = catalog.find(m => m.id === 'test-model');
        assert.equal(entry.owned_by, 'internal_server');
        assert.equal(entry.source_adapter, 'lmarena_all');
        assert.equal(entry.tool_calling, 'emulated');
        const parsed = await parseRequest(request({ model: entry.id }), {
            ...options, getSupportedModels: () => ({ data: catalog }), getModelType: id => worker.getModelType(id)
        });
        assert.equal(parsed.success, true);
        assert.equal(parsed.data.modelId, 'lmarena_all/test-model');
        assert.equal(worker.supports(parsed.data.modelId), true);
        if (config.type === 'merge') {
            assert.deepEqual(worker._getCandidateTypes(parsed.data.modelId), [{ type: 'lmarena_all', modelId: 'test-model' }]);
        }
    }
    const other = new Worker({}, { name: 'other-only', type: 'other' });
    assert.equal(other.supports('lmarena_all/test-model'), false);
});

test('invalid message contents are rejected before tool results can be lost', async () => {
    for (const content of [{ ignored: true }, [null], [{ type: 'text', text: 12 }], null]) {
        const parsed = await parseRequest(request({ messages: [...toolHistory.slice(0, 2), { ...toolHistory[2], content }] }), options);
        assert.equal(parsed.success, false);
        assert.equal(parsed.error.code, 'INVALID_TOOLS');
    }
    const parsed = await parseRequest(request({ messages: [...toolHistory.slice(0, 2), {
        ...toolHistory[2], content: [{ type: 'text', text: '23°C' }]
    }] }), options);
    assert.equal(transcript(parsed.data.prompt).at(-1).content, '23°C');
});
