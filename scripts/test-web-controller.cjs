'use strict';

const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const run = promisify(execFile);
const source = path.resolve(__dirname, '../luci-app-codex-istore/root/usr/share');
const sid = '9'.repeat(32);
const csrf = '3'.repeat(32);
const available = spawnSync('ucode', ['-e', 'import request from "luci.http"; import * as socket from "socket";']).status === 0;

// Exercise LuCI's request wrapper and the actual ucode socket extension, with a synthetic
// dispatcher environment and a disposable Unix socket. No router session is used.
const controller = `
import request from 'luci.http';
let input = json(getenv('INPUT'));
let body = input.body;
let mod = require('workspace');
let req = request(input.http, () => { let chunk = body; body = null; return chunk; });
let env = {
    http: req, ctx: input.ctx, dispatcher: { lang: input.lang },
    ubus: { call: (obj, method, args) => ({ access: obj == 'session' && method == 'access' &&
        args.ubus_rpc_session == input.ctx.authsession && args.scope == 'ubus' &&
        args.object == 'luci.codex-istore' && args.function in input.allow }) }
};
call(mod[input.action], mod, env);
req.close();
`;

function fixture(t) {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-web-'));
    t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
    const socket = path.join(temp, 'api.sock');
    const origins = path.join(temp, 'origins');
    // Both the dispatcher and rpcd must use the same disposable config, even on a live router.
    const isolate = file => fs.readFileSync(path.join(source, file), 'utf8')
        .replace("'codex_istore.origins'", "'fixture_origins'");
    fs.writeFileSync(path.join(temp, 'fixture_origins.uc'), isolate('ucode/codex_istore/origins.uc')
        .replace('/etc/codex-istore-origins', origins));
    fs.writeFileSync(path.join(temp, 'origin_rpc.uc'), isolate('rpcd/ucode/codex-istore'));
    const module = isolate('ucode/luci/controller/codex_istore.uc')
        .replace('/var/run/codex-istore-web/api.sock', socket)
        .replace('/usr/share/codex-istore/index.html', path.resolve(__dirname, '../web/src/launcher.html'));
    fs.writeFileSync(path.join(temp, 'workspace.uc'), module);
    const call = async (options = {}) => {
        const action = options.action || 'api';
        const body = options.raw ?? JSON.stringify({ method: 'workspace_wait', params: { thread: '', revision: '' },
            csrf, ...options.payload });
        const http = {
            REQUEST_METHOD: action === 'web' ? 'GET' : 'POST', HTTP_HOST: 'router.test:8443', HTTPS: 'on',
            HTTP_ORIGIN: 'https://router.test:8443', CONTENT_TYPE: 'application/json',
            CONTENT_LENGTH: String(Buffer.byteLength(body)), ...options.http
        };
        const input = { http, action, body, lang: options.lang, allow: [].concat(options.allow ?? 'workspace'),
            ctx: options.ctx ?? { authsession: sid, authtoken: csrf } };
        const { stdout } = await run('ucode', ['-L', temp, '-e', controller],
            { timeout: 5000, env: { ...process.env, INPUT: JSON.stringify(input) } });
        const [headers, result] = stdout.split('\r\n\r\n');
        return { status: Number(headers.match(/^Status: (\d+)/)[1]), headers, result };
    };
    const manage = async (operation, origin) => {
        const entry = "let service=require('origin_rpc')['luci.codex-istore.origins']; " +
            "let args=json(getenv('DATA')); print(sprintf('%J', service[args.operation ? 'update' : 'list'].call({ args })));";
        const { stdout } = await run('ucode', ['-L', temp, '-e', entry], {
            timeout: 5000, env: { ...process.env, DATA: JSON.stringify({ operation, origin }) }
        });
        return JSON.parse(stdout);
    };
    return { call, socket, origins, manage };
}

test('each device can add and revoke exact proxy origins without copying settings between installs', {
    skip: !available || process.getuid() !== 0
}, async t => {
    const a = fixture(t), b = fixture(t);
    const first = 'https://home.example', second = 'https://other.example:8443';
    const http = { HTTPS: undefined, HTTP_HOST: 'home.example', HTTP_ORIGIN: first };
    const server = net.createServer(client => client.once('data', () => client.end('{"ok":true}\n')));
    server.listen(a.socket);
    await once(server, 'listening');
    t.after(() => server.close());
    assert.deepEqual(await a.manage(), { origins: [] });
    assert.ok(!fs.existsSync(a.origins));
    assert.equal((await a.call({ http })).status, 403);
    assert.deepEqual(await a.manage('add', first), { origins: [first] });
    assert.equal(fs.statSync(a.origins).mode & 0o777, 0o600);
    const inode = fs.statSync(a.origins).ino;
    assert.deepEqual(await a.manage('add', first), { origins: [first] });
    assert.equal(fs.statSync(a.origins).ino, inode);
    assert.equal((await a.call({ http })).status, 200);
    assert.deepEqual(await b.manage(), { origins: [] });
    assert.equal((await b.call({ http })).status, 403);
    assert.deepEqual(await a.manage('add', second), { origins: [first,second] });
    assert.deepEqual(await a.manage('remove', first), { origins: [second] });
    assert.equal((await a.call({ http })).status, 403);
    assert.deepEqual(await a.manage('remove', second), { origins: [] });
    assert.deepEqual(await a.manage(), { origins: [] });
});

test('domain management rejects malformed input and unsafe files and preserves legacy settings', {
    skip: !available || process.getuid() !== 0
}, async t => {
    const { manage, origins } = fixture(t);
    const legacy = 'https://ROUTER.example\nhttps://sub.example:65535\n';
    fs.writeFileSync(origins, legacy, {mode:0o600});
    assert.deepEqual(await manage(), { origins: ['https://router.example','https://sub.example:65535'] });
    for (const origin of [null, {}, [], '', 'http://bad.test', 'https://*.test', 'https://bad.test/',
        'https://bad.test?hello', 'https://bad.test#x', 'https://user@bad.test', 'https://bad.test:0',
        'https://bad.test:65536', 'https://a..b', 'https://-a.test', 'https://a-.test',
        'https://bad.test\nhttps://other.test', 'https://' + 'a'.repeat(64) + '.test']) {
        assert.deepEqual(await manage('add', origin), { error: 'invalid' }, String(origin));
    }
    assert.deepEqual(await manage('replace', 'https://new.test'), {error:'invalid'});
    assert.equal(fs.readFileSync(origins, 'utf8'), legacy);
    const update = () => manage('add', 'https://new.test');
    fs.chmodSync(origins, 0o666);
    assert.deepEqual(await update(), {error:'storage'});
    fs.chmodSync(origins, 0o600);
    fs.renameSync(origins, origins + '.target');
    fs.symlinkSync(origins + '.target', origins);
    assert.deepEqual(await update(), {error:'storage'});
    assert.equal(fs.readFileSync(origins + '.target', 'utf8'), legacy);
    fs.unlinkSync(origins);
    const full = Array.from({length:216}, (_,i) => 'https://h' + String(i).padStart(4, '0') + '.test\n').join('');
    fs.writeFileSync(origins, full.slice(0, 215*19), {mode:0o600});
    assert.deepEqual(await update(), {error:'full'});
    fs.writeFileSync(origins, full);
    assert.deepEqual(await update(), {error:'storage'});
    assert.equal(fs.readFileSync(origins, 'utf8'), full);
});

test('standalone route requires workspace access, uses LuCI language and prevents framing', { skip: !available }, async t => {
    const { call } = fixture(t);
    const options = { action: 'web' };
    assert.equal((await call({ ...options, ctx: {} })).status, 401);
    assert.equal((await call({ ...options, allow: 'status' })).status, 403);
    assert.equal((await call({ ...options, http: { REQUEST_METHOD: 'POST' } })).status, 405);
    const page = await call(options);
    assert.equal(page.status, 200);
    assert.match(page.headers, /cache-control: no-store/i);
    assert.match(page.headers, /x-frame-options: DENY/i);
    assert.match(page.headers, /frame-ancestors 'none'/i);
    assert.match(page.result, /lang="zh-CN"/);
    assert.ok(page.result.includes('name="codex-csrf" content="' + csrf + '"'));
    assert.ok(!page.result.includes(sid));
    const nonce=page.result.match(/<script nonce="([0-9a-f]{32})"/)[1];
    assert.ok(page.headers.includes("style-src-elem 'self' 'nonce-"+nonce+"'"));
    assert.ok(!(await call(options)).result.includes(nonce));
    assert.match((await call({ ...options, lang: 'en-US' })).result, /lang="en"/);
});

test('API rejects wrong verbs, cross-origin requests, forged sessions and insufficient method grants', { skip: !available }, async t => {
    const { call } = fixture(t);
    for (const [options, status] of [
        [{ http: { REQUEST_METHOD: 'GET' } }, 405],
        [{ http: { HTTP_ORIGIN: 'http://router.test:8443' } }, 403],
        [{ http: { HTTP_ORIGIN: 'https://other.test' } }, 403],
        [{ http: { HTTP_ORIGIN: null } }, 403],
        [{ http: { HTTP_X_CODEX_WORKSPACE: '0' } }, 403],
        [{ http: { CONTENT_TYPE: 'text/plain' } }, 415],
        [{ http: { CONTENT_LENGTH: '70000' } }, 413],
        [{ ctx: {} }, 401],
        [{ ctx: { authsession: '0'.repeat(32), authtoken: csrf } }, 401],
        [{ raw: '{' }, 400],
        [{ payload: { csrf: '' } }, 403],
        [{ payload: { session: 'fake' } }, 400],
        [{ payload: { params: { ubus_rpc_session: 'fake' } } }, 400],
        [{ payload: { params: { session: 'fake' } } }, 400],
        [{ payload: { params: { thread: [] } } }, 400],
        [{ payload: { method: 'other' } }, 400],
        [{ payload: { method: 'send' } }, 403]
    ]) assert.equal((await call(options)).status, status, JSON.stringify(options));
});

const root = { authsession: sid, authtoken: csrf, authuser: 'root' };
const hostGrants = ['workspace', 'host_access'];
const host = 'ab'.repeat(16);
const openHost = { method: 'host_open', params: { expected: '/mnt/disk/project', confirm: 'root' } };
const closeHost = { method: 'host_close', params: {}, host };

test('host access is a dedicated write grant outside the workspace and origin ACLs', () => {
    const acl = JSON.parse(fs.readFileSync(path.join(source, 'rpcd/acl.d/luci-app-codex-istore.json')));
    assert.deepEqual(acl['luci-app-codex-istore-host'].write, { ubus: { 'luci.codex-istore': ['host_access'] } });
    for (const [group, entry] of Object.entries(acl)) {
        assert.ok(!entry.read?.ubus?.['luci.codex-istore']?.includes('host_access'));
        if (group !== 'luci-app-codex-istore-host')
            assert.ok(!entry.write?.ubus?.['luci.codex-istore']?.includes('host_access'));
    }
});

test('only LuCI root with workspace and host grants sees the host option', { skip: !available }, async t => {
    const { call } = fixture(t);
    const page = (ctx, allow) => call({ action: 'web', ctx, allow });
    assert.equal((await page(root, ['host_access'])).status, 403);
    for (const [user, grants] of [['root', ['workspace']], ['admin', hostGrants], [undefined, hostGrants]]) {
        const response = await page({ ...root, authuser: user }, grants);
        assert.equal(response.status, 200);
        assert.doesNotMatch(response.result, /name="codex-host"/);
    }
    const response = await page(root, hostGrants);
    assert.equal(response.status, 200);
    assert.match(response.result, /<meta name="codex-host" content="1">/);
    assert.ok(!response.result.includes(sid));
});

test('host requests require an exact envelope, explicit confirmation and fresh grants on every operation', {
    skip: !available
}, async t => {
    const { call } = fixture(t);
    const request = (payload, options) => call({ ctx: root, allow: hostGrants, payload, ...options });
    for (const payload of [openHost, { host }, closeHost]) {
        for (const [options, reason] of [
            [{ ctx: {} }, 'access'],
            [{ ctx: { ...root, authuser: 'admin' }, http: { HTTP_X_FORWARDED_USER: 'root' } }, 'permission'],
            [{ allow: ['workspace'] }, 'permission'],
            [{ allow: ['host_access'] }, 'permission'],
            [{ http: { HTTP_ORIGIN: 'https://foreign.test' } }, 'origin'],
            [{ payload: { ...payload, csrf: 'bad' } }, 'csrf']
        ]) {
            const response = await request(payload, options);
            assert.equal(response.status, reason === 'access' ? 401 : 403);
            assert.equal(JSON.parse(response.result).error, reason);
        }
    }
    assert.equal((await request({ method: 'send', host })).status, 403);
    assert.equal((await request({ method: 'send', host }, { allow: ['send', 'host_access'] })).status, 403);
    for (const payload of [
        { method: 'host_access' }, { ...openHost, host }, { ...openHost, host: null },
        { ...openHost, params: { expected: '/mnt/disk/project' } },
        { ...openHost, params: { confirm: 'root' } },
        { ...openHost, params: { confirm: 'root', other: '/mnt/disk/project' } },
        { ...openHost, params: { expected: '', confirm: 'root' } },
        { ...openHost, params: { expected: 'x'.repeat(4097), confirm: 'root' } },
        { ...openHost, params: { ...openHost.params, confirm: 'yes' } },
        { ...openHost, params: { ...openHost.params, extra: 'value' } },
        { ...closeHost, host: undefined }, { ...closeHost, params: { extra: 'value' } },
        { host, session: sid }, { host, authuser: 'root' }, { params: { host } },
        { host, params: { session: sid } }, { host, params: { host } },
        ...[null, false, 1, [], {}, '', 'open', '0'.repeat(32), 'A'.repeat(32), 'g'.repeat(32),
            host.slice(1), host + 'a', host + '\n'].map(host => ({ host }))
    ]) assert.equal((await request(payload)).status, 400, JSON.stringify(payload));
});

test('only explicit host requests relay the host capability and LuCI supplies the session', {
    skip: !available
}, async t => {
    const { call, socket } = fixture(t);
    const received = [];
    const server = net.createServer(client => client.once('data', data => {
        received.push(JSON.parse(data));
        client.end('{"ok":true}\n');
    }));
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    const poll = { method: 'workspace_wait', params: { thread: '', revision: '' } };
    for (const payload of [poll, openHost, { ...poll, host }, { method: 'stop', params: {task:'123'}, host }, closeHost, poll]) {
        const response = await call({ ctx: root, allow: [...hostGrants, 'stop'], payload });
        assert.equal(response.status, 200);
        const expected = { ...payload, session: sid };
        if (payload === openHost) expected.host = 'open';
        assert.deepEqual(received.pop(), expected);
    }
});

test('HTTPS offload is opt-in for an exact public origin and still requires a valid session, CSRF and ACL', {
    skip: !available || process.getuid() !== 0
}, async t => {
    const { call, socket, origins } = fixture(t);
    const http = { HTTPS: undefined, HTTP_HOST: 'public.test', HTTP_ORIGIN: 'https://public.test',
        HTTP_X_FORWARDED_PROTO: 'https', HTTP_X_FORWARDED_HOST: 'public.test' };
    const blocked = async (options = {}, reason = 'origin') => {
        const reply = await call({ ...options, http: { ...http, ...options.http } });
        assert.equal(reply.status, reason === 'access' ? 401 : 403);
        assert.equal(JSON.parse(reply.result).error, reason);
    };
    await blocked();
    fs.writeFileSync(origins, 'https://*.test\nhttps://public.test/path\nhttp://public.test\n', { mode: 0o600 });
    await blocked();
    fs.appendFileSync(origins, 'https://PUBLIC.test\nhttps://other.test:8443\n');
    const server = net.createServer(client => client.once('data', () => client.end('{"ok":true}\n')));
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    assert.equal((await call({ http })).status, 200);
    assert.equal((await call({ http, ctx: root, allow: hostGrants, payload: openHost })).status, 200);
    assert.equal((await call({ http, ctx: root, allow: hostGrants, payload: { host } })).status, 200);
    await blocked({ ctx: root, payload: openHost }, 'permission');
    assert.equal((await call({ http: { ...http, HTTP_HOST: 'other.test:8443', HTTP_ORIGIN: 'https://other.test:8443' } })).status, 200);
    for (const headers of [
        { HTTP_ORIGIN: 'https://public.test.attacker.test', HTTP_HOST: 'public.test.attacker.test' },
        { HTTP_ORIGIN: 'https://public.test:9443', HTTP_HOST: 'public.test:9443' },
        { HTTP_HOST: 'internal.test' }, { HTTP_ORIGIN: 'https://unlisted.test' },
        { HTTP_ORIGIN: 'null' }, { HTTP_ORIGIN: null }, { HTTP_X_CODEX_WORKSPACE: '0' }
    ]) await blocked({ http: headers });
    await blocked({ ctx: {} }, 'access');
    await blocked({ payload: { csrf: 'bad' } }, 'csrf');
    await blocked({ payload: { method: 'send' } }, 'permission');
    fs.chmodSync(origins, 0o622);
    await blocked();
    fs.chmodSync(origins, 0o600);
    fs.renameSync(origins, origins + '.target');
    fs.symlinkSync(origins + '.target', origins);
    await blocked();
});

test('API checks workspace_wait as workspace and relays just the server session to the Unix socket', { skip: !available }, async t => {
    const { call, socket } = fixture(t);
    const received = [];
    const message = '中文\n'.repeat(6500);
    const server = net.createServer(client => {
        let request = '';
        client.setEncoding('utf8').on('data', data => {
            request += data;
            if (!request.includes('\n')) return;
            received.push(JSON.parse(request));
            client.write('{"message":"');
            client.end(JSON.stringify(message).slice(1) + '}\n');
        });
    });
    server.listen(socket);
    await once(server, 'listening');
    t.after(() => server.close());
    for (const marker of [undefined, '1']) {
        const page = await call({ http: { HTTP_X_CODEX_WORKSPACE: marker } });
        assert.equal(page.status, 200);
        assert.equal(JSON.parse(page.result).message, message);
        assert.deepEqual(received.pop(), { method: 'workspace_wait', params: { thread: '', revision: '' }, session: sid });
    }
});
