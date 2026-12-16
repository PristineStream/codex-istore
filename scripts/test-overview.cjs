'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const source = fs.readFileSync(path.join(__dirname,
    '../luci-app-codex-istore/htdocs/luci-static/resources/view/codex-istore/overview.js'), 'utf8');
const viewModule = new Function('view', 'rpc', 'E', 'L', '_', 'window', source);

function E(tag, attrs = {}, children = []) {
    assert.ok(Array.isArray(children)); // LuCI treats a plain string as HTML.
    return {
        tag, attrs, value: '', children,
        replaceChildren(...elements) { this.children = elements; },
        get textContent() { return this.children.map(c => c.textContent ?? c).join(''); },
        set textContent(text) { this.children = [text]; },
        focus() {}
    };
}

async function mount(options = {}) {
    const calls = [], confirmations = [];
    let origins = [...(options.origins || [])];
    const rpc = { declare({ object, method, params, reject }) {
        assert.equal(object, 'luci.codex-istore.origins');
        assert.equal(reject, true);
        assert.deepEqual(params || [], method === 'list' ? [] : ['operation', 'origin']);
        return async (...args) => {
            calls.push([method, ...args]);
            if (options.denied) throw Error('private RPC details');
            if (options.error) return { error: options.error };
            if (method === 'update') {
                const [action, origin] = args;
                origins = action === 'add' ? [...origins, origin] : origins.filter(o => o !== origin);
            }
            return { origins };
        };
    }};
    const win = {
        location: new URL(options.url || 'https://gateway.example:8443/cgi-bin/luci'),
        confirm: prompt => { confirmations.push(prompt); return options.confirm; }
    };
    const view = viewModule({ extend: v => v }, rpc, E,
        { resource: p => p, url: (...parts) => '/cgi-bin/luci/' + parts.join('/') }, s => s, win);
    const root = view.render();
    function* walk(el) {
        yield el;
        for (const child of el.children) if (child.tag) yield* walk(child);
    }
    const find = (tag, label) => [...walk(root)].find(el => el.tag === tag && (!label || el.textContent === label));
    const button = label => find('button', label);
    const input = value => {
        const field = find('input');
        field.value = value;
        field.attrs.input();
        return button('Add address');
    };
    await new Promise(resolve => setImmediate(resolve));
    return { calls, confirmations, root, find, button, input };
}

test('LuCI launch link stays available without domain management permission', async () => {
    const app = await mount({ denied: true });
    assert.equal(app.find('a').attrs.href, '/cgi-bin/luci/admin/services/codex-istore/web');
    assert.equal(app.find('a').attrs.target, '_blank');
    assert.equal(app.find('input'), undefined);
    assert.doesNotMatch(app.root.textContent, /private RPC/);
    assert.deepEqual(app.calls, [['list']]);
});

test('prefill and paste only preview the canonical HTTPS origin until explicitly added', async () => {
    const app = await mount();
    app.button('Use current address').attrs.click();
    assert.equal(app.find('input').value, 'https://gateway.example:8443');
    const add = app.input('https://EXAMPLE.Test:443/cgi-bin/luci/admin/services/codex-istore/web');
    assert.match(app.root.textContent, /https:\/\/example\.test/);
    assert.deepEqual(app.calls, [['list']]);
    await add.attrs.click();
    assert.deepEqual(app.calls[1], ['update', 'add', 'https://example.test']);
    assert.equal(app.input('https://example.test/').disabled, true);
    await app.input('https://例子.测试:9443/').attrs.click();
    assert.deepEqual(app.calls[2], ['update', 'add', 'https://xn--fsqu00a.xn--0zwm56d:9443']);
});

test('unsafe or ambiguous origins cannot be saved and HTTP cannot be prefilled', async () => {
    const app = await mount({ url: 'http://192.168.1.1/' });
    assert.equal(app.button('Use current address'), undefined);
    for (const value of ['http://router.test', 'https://*.test', 'https://a@b.test',
        'https://user:pass@router.test', 'https://@router.test', 'https://router.test:0',
        'https://router.test:65536', 'https://router.test:', 'https://router..test',
        'https://-a.test', 'https://router.test/other', 'https://router.test\\x',
        'https://%65xample.test', 'https://a.test?bad', 'https://a.test#bad', 'https:///router.test']) {
        const add = app.input(value);
        assert.equal(add.disabled, true, value);
        await add.attrs.click();
    }
    assert.deepEqual(app.calls, [['list']]);
});

test('remove asks for the selected address and honors cancellation and storage failure', async () => {
    const options = { origins: ['https://router', 'https://192.168.1.1'] };
    const app = await mount(options);
    const remove = () => app.button('Remove').attrs.click();
    await remove();
    assert.ok(app.confirmations[0].includes(options.origins[0]));
    assert.deepEqual(app.calls, [['list']]);
    options.confirm = true;
    options.error = 'storage';
    await remove();
    assert.ok(app.root.textContent.includes(options.origins[0]));
    options.error = null;
    await remove();
    assert.deepEqual(app.calls.at(-1), ['update', 'remove', options.origins[0]]);
    assert.ok(!app.root.textContent.includes(options.origins[0]));
    assert.ok(app.root.textContent.includes(options.origins[1]));
});
