// Packaged UI with a synthetic LuCI API. No other requests leave Chromium.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const executablePath = process.env.CHROMIUM || '/usr/bin/chromium';
const app = process.env.APP_ROOT || path.join(__dirname, '../luci-app-codex-istore');
const url = 'https://router.test/cgi-bin/luci/admin/services/codex-istore/web';
const csp = fs.readFileSync(path.join(app, 'root/usr/share/ucode/luci/controller/codex_istore.uc'), 'utf8')
    .match(/'Content-Security-Policy', sprintf\("([^"]+)"/)[1].replaceAll('%s', 'test');
const html = fs.readFileSync(path.join(app, 'root/usr/share/codex-istore/index.html'), 'utf8')
    .replaceAll('__STYLE_NONCE__', 'test').replace('<head>', '<head><meta name="codex-csrf" content="test">');

async function check(browser) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
    const snapshot = {
        state: 'installed', serverState: 'ready', auth: { state: 'connected' }, project: '/mnt/mock/project',
        canWrite: true, threads: [], turns: [], catalogVersion: 1, modelState: 'ready', revision: 'synthetic',
        models: [{ id: 'gpt', name: 'Test', efforts: ['high'], effort: 'high', default: true }]
    };
    const info = { repository: 'team/repo', branch: 'topic', base: 'main', head: 'a'.repeat(40) };
    const pr = { number: 15, title: '<script>danger</script>', author: 'alice', head: 'topic', base: 'main', draft: false };
    const errors = [], calls = [];
    let ticket = 0, denied = false;
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    page.setDefaultTimeout(4000);
    await page.route('**/*', async route => {
        const req = route.request(), address = new URL(req.url());
        assert.equal(address.origin, new URL(url).origin);
        if (address.pathname.endsWith('/web'))
            return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'Content-Security-Policy': csp }, body: html });
        if (/^\/codex-istore\/main\.(js|css)$/.test(address.pathname))
            return route.fulfill({ path: path.join(app, 'htdocs', address.pathname) });
        if (!address.pathname.endsWith('/api')) return route.fulfill({ status: 204 });
        const { method, params, csrf } = req.postDataJSON();
        assert.equal(csrf, 'test');
        assert.equal(req.method(), 'POST');
        let data = {};
        if (method === 'workspace_wait') {
            if (params.revision === snapshot.revision) {
                await new Promise(resolve => setTimeout(resolve, 200));
                data = { unchanged: true, revision: snapshot.revision };
            } else data = snapshot;
        } else if (method === 'project_tools') {
            const { command, mode, expected } = params;
            const payload = JSON.parse(params.payload);
            if (command.startsWith('remote_')) {
                assert.equal(expected, snapshot.project);
                calls.push({ command, mode, payload });
            }
            if (command === 'status') data = { branch: info.branch, revision: info.head, changes: [] };
            if (command === 'remote_info') data = { ...info, ticket: mode === 'write' ? 'fixture-' + (++ticket) : undefined };
            if (command === 'remote_list') data = {
                repository: info.repository, pulls: payload.page === 1 ? [pr] : [], more: payload.page === 1
            };
            if (command === 'remote_push') data = { pushed: true };
            if (command === 'remote_create') data = denied ? { error: 'remote_access' } :
                { pull: { ...pr, number: 16, title: payload.title, draft: payload.draft } };
        }
        return route.fulfill({ json: data });
    });
    const button = name => page.getByRole('button', { name, exact: true }).first();
    const actions = name => calls.filter(c => c.command === name);
    const open = async () => {
        await button('查看更改').click();
        await button('远程仓库').click();
        await button('未关闭的拉取请求').waitFor();
    };
    const confirm = async (name, accept) => {
        const [dialog, click] = [page.waitForEvent('dialog'), button(name).click()];
        const prompt = await dialog;
        const message = prompt.message();
        if (accept) await prompt.accept();
        else await prompt.dismiss();
        await click;
        await page.locator('.cx-remote:not([disabled])').waitFor();
        assert.equal(prompt.type(), 'confirm');
        for (const text of [snapshot.project, 'github.com/' + info.repository, info.branch, info.head])
            assert.ok(message.includes(text), text);
        return message;
    };

    await page.goto(url);
    await page.locator('#cx-prompt').waitFor();
    await open();
    assert.equal(await button('推送分支').count(), 0);
    assert.equal(await button('新建拉取请求').count(), 0);
    await button('未关闭的拉取请求').click();
    const link = page.locator('.cx-remote-pull a');
    assert.equal(await link.getAttribute('href'), 'https://github.com/team/repo/pull/15');
    assert.equal(await link.innerText(), '#15 ' + pr.title);
    assert.equal(await page.locator('.cx-remote-pull script').count(), 0);
    assert.deepEqual(actions('remote_list')[0].payload, { repository: info.repository, page: 1 });
    await button('下一页').click();
    await page.getByText('本页没有未关闭的拉取请求。').waitFor();
    await button('上一页').click();
    await link.waitFor();
    assert.deepEqual(actions('remote_list').map(call => call.payload.page), [1, 2, 1]);
    await page.keyboard.press('Escape');
    await page.locator('#cx-mode').selectOption('write');
    await open();
    info.head = 'b'.repeat(40);
    await button('推送分支').click();
    await page.locator('.cx-remote-error').getByText(/提交、推送目标或确认信息已变化/).waitFor();
    assert.equal(actions('remote_push').length, 0);
    await page.locator('.cx-remote').getByRole('button', { name: '刷新' }).click();
    await page.locator('.cx-remote-branch code').getByText('bbbbbbbbbb').waitFor();
    await confirm('推送分支', false);
    assert.equal(actions('remote_push').length, 0);
    await confirm('推送分支', true);
    await page.getByText('分支已推送到 GitHub。').waitFor();
    const target = { confirm: true, branch: info.branch, head: info.head, repository: info.repository };
    assert.deepEqual(actions('remote_push'), [{ command: 'remote_push', mode: 'write', payload: { ...target, ticket: 'fixture-' + ticket } }]);

    await page.setViewportSize({ width: 375, height: 810 });
    await button('新建拉取请求').click();
    const title = page.getByLabel('拉取请求标题');
    await title.fill('修复测试');
    await page.getByLabel('描述', { exact: true }).fill('仅模拟发布');
    await page.getByLabel('创建为草稿').check();
    denied = true;
    const message = await confirm('创建拉取请求', true);
    assert.match(message, /草稿/);
    assert.match(message, /topic → main/);
    await page.locator('.cx-remote-error').getByText(/GitHub 拒绝了访问/).waitFor();
    assert.equal(await title.inputValue(), '修复测试');
    denied = false;
    await confirm('创建拉取请求', true);
    assert.equal(await link.innerText(), '#16 修复测试');
    assert.equal(await link.getAttribute('href'), 'https://github.com/team/repo/pull/16');
    const creates = actions('remote_create');
    assert.equal(creates.length, 2);
    assert.notEqual(creates[0].payload.ticket, creates[1].payload.ticket);
    assert.deepEqual(creates[1].payload, { ...target, ticket: 'fixture-' + ticket, draft: true, title: '修复测试', base: 'main', body: '仅模拟发布' });
    assert.equal(actions('remote_push').length, 1);
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
}

test('GitHub publishing, read-only access, confirmation and draft retry in Chromium',
    { skip: !fs.existsSync(executablePath) && 'Set CHROMIUM to the browser path' }, async () => {
        const { chromium } = require(process.env.APP_ROOT ? 'playwright-core' : '../web/node_modules/playwright-core');
        const browser = await chromium.launch({ executablePath, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
        try { await check(browser); } finally { await browser.close(); }
    });
