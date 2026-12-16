'use strict';

const assert = require('node:assert/strict');
const loadWeb = require('./web-fixture.cjs');
const { test } = require('node:test');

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

    window.setTimeout = (fn, delay) => delay === 30000 ? -1 : schedule(fn);
    class Node extends EventTarget {
        isConnected = true;
        setAttribute() {}
        appendChild() {}
        replaceChildren() {}
    }
    document.createElementNS = document.createElement = document.createTextNode = () => new Node();
    document.querySelector = () => null;
    const globals = {
        window, document, Node, ResizeObserver: class { observe() {} disconnect() {} },
        fetch: async () => { requests++; return {ok:true, json: async () => status}; }
    };
    const view = loadWeb('workspace', globals).createView();
    const paint = view.paint.bind(view);
    view.paint = data => { view.state = data; };
    const root = view.render(status);
    return {
        root, window, document, timers, view, paint,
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

test('the standalone view sees device sign-in complete through workspace_wait', async () => {
    const app = mountView();
    app.connect();
    await app.tick();
    assert.equal(app.view.state.auth.state, 'connected');
});

test('returning to the app refreshes sign-in immediately and removes listeners after unmount', async () => {
    const app = mountView();
    app.connect();
    app.document.hidden = true;
    app.document.dispatchEvent(new Event('visibilitychange'));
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

test('automatic selection requests its own history without an empty-state flash', () => {
    const view = loadWeb('workspace').createView();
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

test('only a different project clears drafts and resets access, even across a starting snapshot', () => {
    for (const restart of [false, true]) {
        for (const same of [false, true]) {
            const { root, view, paint } = mountView();
            root.classList = view.badge.classList = { toggle() {} };
            root.querySelector = () => root;
            view.conversation = view.paintSetup = view.paintConversation = () => {};
            const ready = { serverState: 'ready', auth: {state:'connected'}, project: '/mnt/drive/a',
                canWrite: true, threads: [], turns: [] };
            paint(ready);
            assert.equal(view.mode, 'read');
            view.mode = 'write';
            view.draft = 'current draft';
            view.drafts.set('older', { text: 'another draft', images: [] });
            view.references = new Map([['skill', 'local']]);
            if (restart) paint({ serverState: 'starting', auth: { state:'unknown' } });
            paint(same ? ready : { ...ready, project: '/mnt/drive/b' });
            assert.equal(view.mode, same ? 'write' : 'read');
            assert.equal(view.draft, same ? 'current draft' : '');
            assert.equal(view.drafts.size, same ? 1 : 0);
            assert.equal(view.references.size, same ? 1 : 0);
        }
    }
});

test('the standalone web client sends same-origin credentials and CSRF with no session override', async () => {
    const calls = [];
    const view = loadWeb('workspace', {
        document: {querySelector: () => ({content:'token'})},
        fetch: async (url, init) => {
            calls.push([url, init]);
            return { ok:true, json:async () => ({auth:{state:'connected'}}) };
        }
    }).createView();
    assert.equal((await view.load()).auth?.state, 'connected');
    const [url, init] = calls[0];
    assert.equal(url, '/cgi-bin/luci/admin/services/codex-istore/api');
    assert.equal(init.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(init.body), {method:'workspace_wait', params:{thread:'',revision:''}, csrf:'token'});
});

test('a successful API action is acknowledged by the composer', async () => {
    const view = loadWeb('workspace', {fetch:async () => ({ok:true,json:async()=>({})})}).createView();
    view.feedback = { replaceChildren() {} };
    view.updateComposer = view.refresh = () => {};
    let accepted = false;
    await view.action('send', [], () => { accepted = true; });
    assert.equal(accepted, true);
});

test('an expired web session does not retry with a different identity', async () => {
    let calls = 0;
    const view = loadWeb('workspace', {fetch:async () => { calls++; return {status:403}; }}).createView();
    assert.equal((await view.load()).error, 'access');
    assert.equal(calls,1);
});

test('workspace distinguishes LuCI rejections without exposing proxy responses', async () => {
    let response;
    const view = loadWeb('workspace', {fetch: async () => response}).createView();
    for (const error of ['origin', 'csrf', 'permission']) {
        response = {status: 403, json: async () => ({error})};
        assert.equal((await view.load()).error, error);
    }
    response = {status: 403, json: async () => ({error: 'unrecognized proxy response'})};
    assert.equal((await view.load()).error, 'access');
    response = {status: 403, json: async () => JSON.parse('<html>')};
    assert.equal((await view.load()).error, 'access');
    response = {status: 401, json: async () => ({error: 'origin'})};
    assert.equal((await view.load()).error, 'access');
});

test('host credentials stay in one page, and late actions cannot fall back to normal access', async () => {
    const token = 'a'.repeat(32);
    const calls = [];
    const document = {querySelector: q => ({content:q.includes('codex-host') ? '1' : 'csrf'})};
    const fetch = async (url, init) => {
        assert.equal(url, '/cgi-bin/luci/admin/services/codex-istore/api');
        const body = JSON.parse(init.body);
        calls.push({ ...body, keepalive: init.keepalive });
        assert.equal(body.csrf,'csrf');
        const data = body.method === 'host_open' ? {host:token} : {auth:{state:'connected'}, project:body.host?'/':'ordinary', hostMode:!!body.host, canWrite:true};
        return {ok:true, json:async () => data};
    };
    const ordinary = loadWeb('api', {document, fetch});
    const elevated = loadWeb('api', {document, fetch});
    await elevated.openHost('ordinary', () => {});
    assert.deepEqual(calls[0].params, {expected:'ordinary',confirm:'root'});
    assert.equal(calls[0].host, undefined);
    assert.equal((await elevated.callWorkspace('')).project, '/');
    assert.equal(calls[1].host, token);
    assert.equal((await ordinary.callWorkspace('')).project, 'ordinary');
    assert.equal(calls[2].host, undefined);
    elevated.closeHost();
    elevated.closeHost();
    assert.equal(calls[3].method, 'host_close');
    assert.equal(calls[3].keepalive, true);
    assert.equal(calls[3].host, token);
    await assert.rejects(elevated.invoke('project_tools', ['pty_read','{}','/','write']), /host_expired/);
    assert.equal(calls.length, 4);
});

test('host access fails closed without a root marker or a valid token', async () => {
    let requests = 0, marker = '0', response = {host:'invalid'};
    const api = loadWeb('api', {
        document:{querySelector: () => ({content:marker})},
        fetch: async () => {requests++; return {ok:true,json:async () => response};}
    });
    await assert.rejects(api.openHost('project', () => {}), /permission/);
    assert.equal(requests, 0);
    marker = '1';
    await assert.rejects(api.openHost('project', () => {}), /host_unavailable/);
    response = {error:'host_busy'};
    await assert.rejects(api.openHost('project', () => {}), /host_busy/);
    response = {host:'b'.repeat(32)};
    let expired = 0;
    await api.openHost('project', () => {expired++;});
    response = {error:'host_expired'};
    await api.callWorkspace('');
    assert.equal(expired, 1);
});

test('host logout and a mismatched workspace both retire the page before any further calls', async () => {
    for (const logout of [true, false]) {
        const exits = [], calls = [];
        const api = loadWeb('api', {
            document:{querySelector: () => ({content:'1'})},
            fetch: async (url, init) => {
                const {method} = JSON.parse(init.body);
                calls.push(method);
                const response = method === 'host_open' ? {host:'c'.repeat(32)}
                    : method === 'workspace_wait' ? {auth:{state:'connected'},project:'ordinary',canWrite:true} : {};
                return {ok:true,json:async () => response};
            }
        });
        await api.openHost('project', expired => exits.push(expired));
        if (logout) await api.invoke('logout', []);
        else assert.equal((await api.callWorkspace('')).error, 'host_expired');
        assert.deepEqual(exits, [!logout]);
        await assert.rejects(api.invoke('send', []), /host_expired/);
        assert.deepEqual(calls, ['host_open', logout ? 'logout' : 'workspace_wait', 'host_close']);
    }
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

