'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const app = path.join(__dirname, '../luci-app-codex-istore');
const source = fs.readFileSync(path.join(app, 'htdocs/luci-static/resources/view/codex-istore/overview.js'), 'utf8');
const { Workspace } = require(path.join(app, 'root/usr/share/codex-istore/service.js'));

function mountView() {
    const timers = new Map();
    const window = new EventTarget();
    const document = new EventTarget();
    document.hidden = false;
    let nextTimer = 0;
    let status = { auth: { state: 'code' } };
    let requests = 0;
    const schedule = callback => {
        timers.set(++nextTimer, callback);
        return nextTimer;
    };
    window.setTimeout = window.setInterval = schedule;
    window.clearTimeout = window.clearInterval = id => timers.delete(id);

    const globals = {
        window, document, setTimeout: schedule, clearTimeout: window.clearTimeout,
        E: () => ({ isConnected: true }),
        L: { resource: name => name },
        _: value => value,
        view: { extend: definition => definition },
        rpc: { declare: () => async () => { requests++; return status; } },
        // LuCI's global Poll may have initialized with no queued jobs.
        // In that case add() accepts callbacks but never starts its timer.
        poll: { add() {}, remove() {} }
    };
    const view = vm.runInNewContext('(function() {' + source + '})()', globals);
    view.paint = data => { view.state = data; };
    const root = view.render(status);
    return {
        root, window, document, timers, view,
        connect() { status = { auth: { state: 'connected' } }; },
        requests: () => requests,
        async tick() {
            for (const [id, callback] of [...timers]) {
                timers.delete(id);
                await callback();
            }
            await new Promise(resolve => setImmediate(resolve));
        }
    };
}

test('the embedded view sees device sign-in complete without LuCI global polling', async () => {
    const app = mountView();
    app.connect();
    await app.tick();
    assert.equal(app.view.state.auth.state, 'connected');
});

test('returning to the app refreshes sign-in immediately and removes listeners after unmount', async () => {
    const app = mountView();
    app.connect();
    app.document.hidden = true;
    await app.tick();
    assert.equal(app.requests(), 0);
    app.document.hidden = false;
    app.document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.view.state.auth.state, 'connected');
    app.root.isConnected = false;
    await app.tick();
    assert.equal(app.timers.size, 0);
    const count = app.requests();
    app.window.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.requests(), count);
});

test('stop targets a new task even after its conversation ID changes', async () => {
    const app = new Workspace();
    app.disk = { status: {}, release: '', volumes: [] };
    app.serverState = 'ready';
    app.auth = { state: 'connected' };
    let startThread;
    app.server = { request(method) {
        if (method === 'thread/start') return new Promise(resolve => { startThread = resolve; });
        return Promise.resolve({ turn: { id: 'turn-1' }, data: [] });
    } };
    app.send({ thread: '', text: 'Check the project', mode: 'read' });
    const shown = app.snapshot('').current;
    assert.equal(typeof shown.task, 'string');
    startThread({ thread: { id: 'new-thread' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.current.thread, 'new-thread');
    app.stop(shown.thread, 'previous-task');
    assert.equal(app.current.state, 'running');
    app.stop(shown.thread, shown.task);
    assert.equal(app.current.state, 'stopping');
});

test('refreshing a finished conversation keeps its loaded messages visible', () => {
    const app = new Workspace();
    app.disk = { status: {}, release: '', volumes: [] };
    app.serverState = 'ready';
    app.auth = { state: 'connected' };
    app.server = { request: () => new Promise(() => {}) };
    app.current = { task: 'active', id: 'turn-2', thread: 'thread-1', state: 'running', items: [{ text: 'second question' }] };
    app.history.set('thread-1', { loading: false, turns: [{ id: 'turn-1', items: [{ text: 'first answer' }] }] });
    app.finish(app.current, 'completed');
    const view = app.snapshot('thread-1');
    assert.equal(view.historyState, 'loading');
    assert.equal(view.turns[0]?.items[0].text, 'first answer');
});

test('automatic selection requests its own history without an empty-state flash', () => {
    const view = vm.runInNewContext('(function() {' + source + '})()', {
        _: value => value,
        view: { extend: definition => definition },
        rpc: { declare: () => () => {} }
    });
    view.thread = '';
    view.follow = true;
    view.layout = 'conversation';
    view.badge = { textContent: 'ChatGPT connected' };
    view.paintConversation = () => {};
    let target;
    view.refreshSelection = () => { target = view.thread; };
    const data = {
        serverState: 'ready', auth: { state: 'connected' },
        current: { thread: 'new-id', state: 'completed', items: [] },
        threads: [{ id: 'new-id' }], turns: [], historyState: ''
    };
    view.paint(data);
    assert.equal(target, 'new-id');
    assert.equal(view.state.historyState, 'loading');
});

test('sending a follow-up retains the completed response until it reaches stored history', async () => {
    const app = new Workspace();
    app.disk = { status: {}, release: '', volumes: [] };
    app.serverState = 'ready';
    app.auth = { state: 'connected' };
    app.loaded = 'thread-1';
    app.threads = [{ id: 'thread-1' }];
    let storedHistory;
    app.server = { request(method) {
        if (method === 'thread/turns/list') return new Promise(resolve => { storedHistory = resolve; });
        return new Promise(() => {});
    } };
    app.current = { task:'t1', id:'turn-1', thread:'thread-1', state:'running', items:[{ role:'agent', text:'first answer' }] };
    app.finish(app.current, 'completed');
    app.snapshot('thread-1');
    app.send({ thread:'thread-1', text:'follow-up', mode:'read' });
    assert.equal(app.snapshot('thread-1').turns[0]?.items[0].text, 'first answer');
    storedHistory({ data: [{ id:'turn-1', status:'completed', items:[{ type:'agentMessage', text:'first answer' }] }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.snapshot('thread-1').turns.length, 1);
});

test('stop uses the turn-started event even if the request is still pending', () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    app.threads = [{ id: 'thread-1' }];
    app.loaded = 'thread-1';
    const requests = [];
    app.server = { request(method, params) {
        requests.push({ method, params });
        return new Promise(() => {});
    } };
    app.send({ thread:'thread-1', text:'start', mode:'read' });
    app.stop('thread-1', app.current.task);
    app.notify('turn/started', { threadId:'thread-1', turn:{ id:'turn-1' } });
    assert.equal(requests[1]?.method, 'turn/interrupt');
    assert.equal(requests[1]?.params.turnId, 'turn-1');
});

test('load retries a broken embedded RPC transport through the LuCI endpoint', async () => {
    const calls = [];
    const view = vm.runInNewContext('(function() {' + source + '})()', {
        _: value => value, view: { extend: value => value },
        L: { url: (...parts) => '/' + parts.join('/') },
        rpc: { declare: () => async () => { throw new Error('No related RPC reply'); }, getSessionID: () => 'test' },
        request: { post: async (url, frame) => {
            calls.push([url, frame]);
            return { ok: true, json: () => ({ jsonrpc: '2.0', id: frame.id, result: [0, { state: 'installed', auth: { state: 'connected' } }] }) };
        } }
    });
    assert.equal((await view.load()).auth?.state, 'connected');
    assert.equal(calls[0][0], '/admin/ubus');
    assert.equal(calls[0][1].params[2], 'workspace');
});

test('workspace exposes the model catalog and sends validated per-turn choices', async () => {
    const app = new Workspace();
    app.disk = { status: {}, release: '', volumes: [] };
    app.serverState = 'ready';
    app.auth = { state: 'connected' };
    const calls = [];
    app.server = { request: async (method, params) => {
        calls.push([method, params]);
        if (method === 'model/list') return { data: [
            { model: 'vision', displayName: 'Vision', inputModalities: ['text', 'image'], isDefault: true,
                defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }
        ] };
        if (method === 'thread/start') return { thread: { id: 'test' } };
        if (method === 'turn/start') return { turn: { id: 'turn' } };
    } };
    app.snapshot('');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.snapshot('').models?.[0]?.name, 'Vision');
    assert.equal(app.send({ thread: '', text: 'test', mode: 'read', model: 'vision', effort: 'invalid' }).error, 'model');
    assert.deepEqual(app.send({ thread: '', text: 'test', mode: 'read', model: 'vision', effort: 'high' }), {});
    await new Promise(resolve => setImmediate(resolve));
    const turn = calls.find(item => item[0] === 'turn/start')[1];
    assert.equal(turn.model, 'vision');
    assert.equal(turn.effort, 'high');
});

test('uploaded images are bound to the RPC session and passed as private local inputs', async () => {
    const app = new Workspace();
    app.refresh = () => {};
    app.serverState = 'ready';
    app.auth = { state: 'connected' };
    app.imageDirectory = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'codex-test-images-'));
    app.imageGroup = process.getgid();
    const session = 'a'.repeat(32);
    const upload = 'c'.repeat(32);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFUlEQVR4nGNg2PKGNDSqYVTD8NUAADxUoBASB7iTAAAAAElFTkSuQmCC', 'base64');
    let turn;
    app.server = { request: async (method, params) => {
        if (method === 'thread/start') return { thread: { id: 'test' } };
        if (method === 'turn/start') { turn = params; return { turn: { id: 'turn' } }; }
        return { data: [] };
    } };
    try {
        const image = { session, upload, type: 'image/png', size: String(png.length), offset: '0', data: png.toString('base64') };
        assert.equal(app.dispatch('upload', image).error, undefined);
        assert.equal(app.dispatch('upload', image).error, undefined);
        const task = { thread: '', text: '', mode: 'read', images: JSON.stringify([upload]) };
        assert.equal(app.send({ ...task, session:'b'.repeat(32) }).error, 'image');
        assert.deepEqual(app.send({ ...task, session }), {});
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(turn.input[0].type, 'localImage');
        assert.match(turn.input[0].path, /^\/uploads\/[0-9a-f]+\.png$/);
        const imagePath = path.join(app.imageDirectory, path.basename(turn.input[0].path));
        assert.deepEqual(fs.readFileSync(imagePath), png);
        app.finish(app.current, 'completed');
        assert.equal(fs.existsSync(imagePath), false);
    } finally {
        fs.rmSync(app.imageDirectory, { recursive: true });
    }
});

test('the same submission is acknowledged without creating a second turn', async () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    let started = 0;
    app.server = { request: async method => {
        if (method === 'thread/start') { started++; return { thread: { id: 'test' } }; }
        if (method === 'turn/start') return { turn: { id: 'turn' } };
        return { data: [] };
    } };
    const task = { thread: '', text: 'one task', mode: 'read', session: 'a'.repeat(32), submission: 'b'.repeat(32) };
    assert.deepEqual(app.send(task), {});
    await new Promise(resolve => setImmediate(resolve));
    app.finish(app.current, 'completed');
    assert.deepEqual(app.send(task), {});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, 1);
});

test('workspace reconnects after a temporary app-server failure', () => {
    const app = new Workspace({ prepare: () => { throw new Error('test provisioning reached'); } });
    app.disk = { release: '/test' };
    app.serverState = 'failed';
    app.reconnectAt = Date.now() - 1;
    app.connect();
    assert.equal(app.serverState, 'storage');
});

test('a successful bodyless uhttpd action is acknowledged by the composer', async () => {
    const view = vm.runInNewContext('(function() {' + source + '})()', {
        _: value => value, E: () => ({}),
        dom: { content() {} },
        view: { extend: value => value },
        rpc: { declare: () => async () => 0 }
    });
    view.updateComposer = view.refresh = () => {};
    let accepted = false;
    await view.action('send', [], () => { accepted = true; });
    assert.equal(accepted, true);
});

test('the LuCI fallback can use its authenticated cookie with the bootstrap RPC ID', async () => {
    const zero = '0'.repeat(32);
    let forwarded;
    const view = vm.runInNewContext('(function() {' + source + '})()', {
        _: value => value, view: { extend: value => value },
        L: { url: (...parts) => '/' + parts.join('/') },
        rpc: { declare: () => async () => { throw new Error('RPC error -32002: Access denied'); }, getSessionID: () => zero },
        request: { post: async (url, frame) => {
            forwarded = frame.params[0];
            return { ok: true, json: () => ({ id: frame.id, result: [0, { auth: { state: 'connected' } }] }) };
        } }
    });
    assert.equal((await view.load()).auth?.state, 'connected');
    assert.equal(forwarded, zero);
});

test('deleting a recent session uses native thread/delete and invalidates stale history', async () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    app.threads = [{ id: 'recent' }];
    app.loaded = 'recent';
    app.history.set('recent', { turns: [] });
    let staleList;
    app.server = { request(method, params) {
        if (method === 'thread/list') return new Promise(resolve => { staleList ||= resolve; });
        assert.equal(method, 'thread/delete');
        assert.deepEqual(params, { threadId: 'recent' });
        return Promise.resolve({});
    } };
    app.listThreads();
    assert.deepEqual(await app.threadAction('delete', 'recent'), {});
    staleList({ data: [{ id: 'recent', preview: 'deleted' }] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(app.knownThread('recent'), false);
    assert.equal(app.loaded, null);
    assert.equal(app.history.has('recent'), false);
});

test('turns use the selected cwd and native skills discovered for it', async () => {
    const app = new Workspace();
    const cwd = '/mnt/data/project';
    app.project = app.cwd = cwd;
    app.auth = { state: 'connected' };
    let options;
    app.server = { async request(method, params) {
        if (method === 'skills/list') {
            assert.deepEqual(params.cwds, [cwd]);
            return { data: [{ cwd, skills: [
                { name: 'test:example', enabled: true, path: cwd + '/.agents/skills/example/SKILL.md' },
                { name: 'test:example', enabled: true, path: '/home/codex/plugins/cache/test/SKILL.md', pluginId: 'test@fixture' }
            ] }] };
        }
        if (method === 'plugin/list') return { marketplaces: [] };
        if (method === 'app/list') return { data: [] };
        if (method === 'thread/start') return { thread: { id: 'example-thread' } };
        assert.equal(method, 'turn/start');
        options = params;
        return { turn: { id: 'example-turn' } };
    } };
    const catalog = await app.catalog();
    assert.deepEqual(app.send({ thread: '', text: 'stale prompt', mode: 'write', expected: '/old' }), { error: 'project_changed' });
    app.send({ thread: '', text: 'Run $test:example', mode: 'read', expected: cwd, references: JSON.stringify([catalog.skills[1].key]) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(options.cwd, cwd);
    assert.equal(options.summary, 'auto');
    assert.deepEqual(options.input[1], { type: 'skill', name: 'test:example', path: '/home/codex/plugins/cache/test/SKILL.md' });
});

test('the transcript only publishes native summaries and tool activity', () => {
    const app = new Workspace();
    app.disk = { status: {}, release: '', volumes: [] };
    app.auth = { state: 'connected' };
    app.serverState = 'ready';
    app.current = { task: 'task', id: 'turn', thread: 'thread', state: 'running', items: [{ text: 'prompt' }] };
    app.server = { request: () => new Promise(() => {}) };
    const event = { threadId: 'thread', turnId: 'turn' };
    app.notify('item/reasoning/textDelta', { ...event, itemId: 'reason', delta: 'private thinking' });
    app.notify('item/reasoning/summaryTextDelta', { ...event, itemId: 'reason', summaryIndex: 0, delta: 'Public summary' });
    app.notify('item/completed', { ...event, item: { id: 'reason', type: 'reasoning', summary: ['Public summary'], content: ['private'] } });
    app.notify('item/completed', { ...event, item: { id: 'tool', type: 'mcpToolCall', server: 'docs', tool: 'find', status: 'completed', result: 'private output' } });
    const current = app.snapshot('thread').current;
    assert.equal(current.trace[0].title, 'Public summary');
    assert.equal(current.trace[1].title, 'docs · find');
    assert.doesNotMatch(JSON.stringify(current), /private/);
});

test('catalog commands only query their own native inventory', async () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    const calls = [];
    app.server = { async request(method, params) {
        calls.push([method, params]);
        if (method === 'skills/list') return { data: [{ cwd: '/workspace', skills: [{ name: 'fixture-skill', path: '/fixture/SKILL.md', enabled: true }] }] };
        if (method === 'plugin/list') return { marketplaces: [] };
        if (method === 'plugin/installed') return { marketplaces: [] };
        if (method === 'app/installed') return { apps: [{ id: 'fixture', runtimeName: 'Fixture App', enabled: true, callable: true }] };
        throw new Error('unexpected request: ' + method);
    } };
    const skills = await app.catalog('skills');
    assert.equal(skills.skills[0].name, 'fixture-skill');
    assert.deepEqual(calls.map(([method]) => method), ['skills/list']);
    calls.length = 0;
    const apps = await app.catalog('apps');
    assert.equal(apps.apps[0].slug, 'fixture-app');
    assert.deepEqual(calls.map(([method]) => method), ['app/installed']);
    calls.length = 0;
    const plugins = await app.catalog('plugins');
    assert.deepEqual(plugins.plugins, []);
    assert.deepEqual(calls.find(([method]) => method === 'plugin/list')?.[1].marketplaceKinds, ['local']);
    assert.ok(!calls.some(([method]) => method.startsWith('skills/') || method.startsWith('app/')));
    assert.ok(app.nativeCatalog.references.has(skills.skills[0].key));
    assert.ok(app.nativeCatalog.references.has(apps.apps[0].key));
});

test('an oversized RPC response never kills the app server or loses the next frame', () => {
    const { AppServer } = require(path.join(app, 'root/usr/share/codex-istore/app-server.js'));
    const client = Object.create(AppServer.prototype);
    const results = [];
    client.buffer = '';
    client.close = () => assert.fail('the app server was stopped');
    client.pending = new Map([
        [7, { reject: err => results.push(err.message) }],
        [8, { resolve: value => results.push(value) }]
    ]);
    client.receive('{"jsonrpc":"2.0","id":7,"result":"' + 'x'.repeat(8 * 1024 * 1024));
    assert.equal(client.buffer.length, 0);
    client.receive('tail of the rejected frame');
    client.receive('"}\n{"jsonrpc":"2.0","id":8,"result":{"ok":true}}\n');
    assert.deepEqual(results, ['response_too_large', { ok: true }]);
});

test('Enter sends while Shift+Enter, input composition and key repeat do not submit', () => {
    const { view } = mountView();
    let sends = 0;
    view.sendPrompt = () => sends++;
    const press = overrides => {
        let prevented = false;
        view.composerKeydown({ key: 'Enter', preventDefault() { prevented = true; }, ...overrides });
        return prevented;
    };
    assert.equal(press({ shiftKey: true }), false);
    assert.equal(press({ isComposing: true }), false);
    assert.equal(press({ keyCode: 229 }), false);
    assert.equal(press({ ctrlKey: true }), false);
    assert.equal(press({ repeat: true }), true);
    assert.equal(press({}), true);
    assert.equal(sends, 1);
});

test('a persisted native fork stays selectable even when the recent list omits it', async () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    app.threads = [{ id: 'source', title: 'Source' }];
    let archived = false;
    const fork = { id: 'fork', forkedFromId: 'source', path: '/home/codex/sessions/fork.jsonl', updatedAt: 2 };
    app.server = { async request(method, params) {
        if (method === 'thread/list') return { data: params.archived && archived ? [fork] : [{ id: 'source', name: 'Source', updatedAt: 1 }] };
        if (method === 'thread/fork' || method === 'thread/read') return { thread: fork };
        if (method === 'thread/archive') { archived = true; return {}; }
        if (method === 'thread/unarchive') { archived = false; return { thread: fork }; }
        if (method === 'thread/delete') return {};
        assert.fail(method);
    } };
    const settle = () => new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await app.threadAction('fork', 'source'), { thread: 'fork' });
    await settle();
    assert.ok(app.knownThread('fork'));
    assert.deepEqual(await app.threadAction('archive', 'fork'), {});
    await settle();
    assert.equal(app.knownThread('fork'), false);
    assert.equal((await app.catalog('archived')).archived[0].id, 'fork');
    assert.deepEqual(await app.threadAction('unarchive', 'fork'), {});
    await settle();
    assert.ok(app.knownThread('fork'));
    assert.deepEqual(await app.threadAction('delete', 'fork'), {});
    await settle();
    assert.equal(app.knownThread('fork'), false);
});

test('the first skills list waits for installed plugin discovery and retains skill names in a large catalog', async () => {
    const app = new Workspace();
    app.auth = { state: 'connected' };
    let ready;
    const methods = [];
    const skills = Array.from({ length: 150 }, (_, i) => ({
        name: 'skill-' + i, enabled: true, path: '/skills/' + i, description: '说明'.repeat(100), pluginId: 'fixture@market'
    }));
    app.server = { async request(method) {
        methods.push(method);
        if (method === 'plugin/installed') return new Promise(resolve => { ready = resolve; });
        if (method === 'skills/list') return { data: [{ cwd: '/workspace', skills }] };
        assert.fail(method);
    } };
    app.installedPlugins(app.server, '/workspace');
    const result = app.catalog('skills');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(methods, ['plugin/installed']);
    ready({ marketplaces: [] });
    const listed = await result;
    assert.deepEqual(methods, ['plugin/installed', 'skills/list']);
    assert.equal(listed.skills.length, skills.length);
    assert.equal(listed.skills.at(-1).name, 'skill-149');
    assert.equal(listed.skillErrors, false);
});

test('a native question is bound to its turn and forwards only the submitted choices', () => {
    const { AppServer } = require(path.join(app, 'root/usr/share/codex-istore/app-server.js'));
    const service = new Workspace();
    service.auth = { state: 'connected' };
    service.current = { thread: 'thread', id: 'turn', task: 'task', state: 'running', items: [{ text: 'Prompt' }] };
    const writes = [];
    const server = service.server = Object.create(AppServer.prototype);
    server.write = message => writes.push(message);
    server.on('user-input', (id, data) => service.requestUserInput(server, id, data));
    const params = { threadId: 'thread', turnId: 'turn', questions: [
        { id: 'choice', header: 'Choice', question: 'Which option?', options: [{ label: 'Yes', description: 'Agree.' }, { label: 'No', description: 'Decline.' }] },
        { id: 'details', header: 'Details', question: 'Any details?', options: null }
    ] };
    server.handle({ id: 0, method: 'item/tool/requestUserInput', params });
    assert.deepEqual(writes, []);
    const request = service.current.inputRequests.get(0);
    assert.ok(request);
    assert.deepEqual(service.submitUserInput('other-task', request.token, '[{"option":1},{"text":"Details"}]'), { error: 'answer_expired' });
    assert.deepEqual(service.submitUserInput('task', request.token, '[{"option":2},{"text":"Details"}]'), { error: 'answer_invalid' });
    assert.deepEqual(writes, []);
    assert.deepEqual(service.submitUserInput('task', request.token, '[{"option":1},{"text":"Details"}]'), {});
    assert.deepEqual(JSON.parse(JSON.stringify(writes[0])), {
        id: 0, result: { answers: { choice: { answers: ['No'] }, details: { answers: ['Details'] } } }
    });
    assert.deepEqual(service.submitUserInput('task', request.token, '[{"option":0},{"text":"Other"}]'), { error: 'answer_expired' });
    server.handle({ id: 2, method: 'item/permissions/requestApproval', params });
    assert.equal(writes[1].error.code, -32601);
    server.handle({ id: 99, method: 'item/tool/requestUserInput', params: { ...params, turnId: 'old-turn' } });
    assert.equal(writes[2].error.code, -32601);
    assert.equal(service.current.inputRequests.size, 0);
    server.handle({ id: 3, method: 'item/tool/requestUserInput', params });
    service.notify('serverRequest/resolved', { threadId: 'thread', requestId: 3 });
    assert.equal(service.current.inputRequests.size, 0);
});

test('a cancellation notification arriving after the RPC reply does not show a login failure', async () => {
    const app = new Workspace();
    app.auth = { state: 'code' };
    app.loginId = 'device-login';
    app.server = { request: async () => ({ status: 'canceled' }) };
    app.cancelLogin();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(app.auth, { state: 'signed_out' });
    app.notify('account/login/completed', { loginId: 'device-login', success: false });
    assert.deepEqual(app.auth, { state: 'signed_out' });
});

test('a new device login refreshes installed plugin discovery for the new account', async () => {
    const app = new Workspace();
    let generation = 0;
    app.auth = { state: 'connected' };
    app.server = { async request(method) {
        if (method === 'plugin/installed') return { generation: ++generation, marketplaces: [] };
        if (method === 'account/login/start') return { loginId: 'new-login', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH' };
        return { data: [] };
    } };
    assert.equal((await app.installedPlugins(app.server, '/workspace').request).generation, 1);
    app.auth = { state: 'signed_out' };
    app.authorize();
    await new Promise(resolve => setImmediate(resolve));
    app.notify('account/login/completed', { loginId: 'new-login', success: true });
    assert.equal((await app.installedPlugins(app.server, '/workspace').request).generation, 2);
});

test('a corrupted PNG is rejected after the final upload chunk', () => {
    const { Attachments } = require(path.join(app, 'root/usr/share/codex-istore/attachments.js'));
    const images = new Attachments();
    const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64');
    const request = { session: 'a'.repeat(32), upload: 'b'.repeat(32), type: 'image/png', size: String(data.length) };
    assert.deepEqual(images.upload({ ...request, offset: '0', data: data.subarray(0, 30).toString('base64') }), {});
    assert.deepEqual(images.upload({ ...request, offset: '30', data: data.subarray(30).toString('base64') }), { error: 'image_invalid' });
    assert.equal(images.staged.size, 0);
});

test('a cancellation after device authorization keeps the account connected', async () => {
    const app = new Workspace();
    app.auth = { state: 'code' };
    app.loginId = 'device-login';
    app.server = { async request(method) {
        if (method === 'account/login/cancel') return { status: 'notFound' };
        if (method === 'account/read') return { account: { type: 'chatgpt' } };
        if (method === 'plugin/installed') return { marketplaces: [] };
        return { data: [] };
    } };
    app.cancelLogin();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(app.auth, { state: 'connected' });
    assert.equal(app.loginId, null);
});
