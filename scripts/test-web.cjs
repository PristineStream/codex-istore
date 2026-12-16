// Browser-level contract test for the packaged site. All task and ChatGPT data are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const executablePath = process.env.CHROMIUM || '/usr/bin/chromium';
const app = process.env.APP_ROOT || path.join(__dirname, '../luci-app-codex-istore');
const url = 'https://router.test/cgi-bin/luci/admin/services/codex-istore/web';
const csp = fs.readFileSync(path.join(app, 'root/usr/share/ucode/luci/controller/codex_istore.uc'), 'utf8')
    .match(/'Content-Security-Policy', sprintf\("([^"]+)"/)[1].replace('%s','test');
const html = fs.readFileSync(path.join(app, 'root/usr/share/codex-istore/index.html'), 'utf8')
    .replace('__STYLE_NONCE__', 'test').replace('<head>', '<head><meta name="codex-csrf" content="test">');
const today = Math.floor(Date.now() / 1000);
const thread = '12345678-1234-1234-1234-123456789abc';
const example = {
    state:'installed', serverState:'ready', auth:{state:'connected'}, project:'/mnt/drive/codex-istore',
    canWrite:true, models:[{id:'gpt',name:'GPT-5.5',efforts:['low','high'],effort:'high',default:true,image:true}],
    threads:[{id:thread,title:'优化项目启动速度',updatedAt:today-240},{id:'second',title:'整理配置和部署文档',updatedAt:today-7800},
        {id:'third',title:'补充端到端测试',updatedAt:today-120000}],
    turns:[], catalogVersion:1, modelState:'ready'
};
const history = [{id:'turn-a',items:[{role:'user',text:'项目的入口在哪里？'},
    {role:'agent',text:'入口位于 `web/src/main.ts`。\n\n~~~ts\nconst workspace = createView();\n~~~\n\n[查看文档](https://example.org/)'}],
    trace:[{kind:'command',title:'ls web/src',status:'completed'}]}];

async function check(browser) {
    const page = await browser.newPage({viewport:{width:1280,height:800},colorScheme:'light', reducedMotion:'reduce'});
    const errors = [], received = [];
    let snapshot = structuredClone(example), expire = false;
    const tasks = new Map(), stops = [];
    const shell = {id:'mock-pty',input:'',output:'\x1b[32m/workspace\x1b[0m $ ',closed:false};
    page.on('pageerror', e => { console.error(e); errors.push(e.message); });
    page.on('console', m => { if(m.type()==='error' && !m.text().includes('403')) errors.push(m.text()); });
    page.setDefaultTimeout(4000);
    await page.route('**/*', async route => {
        const req = route.request(), requestPath = new URL(req.url()).pathname;
        if (requestPath.endsWith('/web')) return route.fulfill({contentType:'text/html; charset=utf-8',headers:{'Content-Security-Policy':csp},body:html});
        if (!requestPath.endsWith('/api')) {
            if (/^\/codex-istore\/main\.(js|css)$/.test(requestPath)) return route.fulfill({path:path.join(app,'htdocs',requestPath)});
            return route.fulfill({status:204});
        }
        const {method,params,csrf}=req.postDataJSON();
        assert.equal(csrf,'test');
        assert.equal(req.method(),'POST');
        received.push({method,params});
        if (expire) return route.fulfill({status:403,json:{error:expire}});
        let data = {};
        if (method==='workspace_wait') {
            const next={...snapshot, current:tasks.get(params.thread) || null, maxTasks:4,
                tasks:[...tasks.values()].filter(t=>t.state==='running').map(({items,...rest})=>rest), turns:params.thread===thread ? history : [], historyCursor:params.thread===thread?'c1':''};
            const revision = require('crypto').createHash('sha256').update(JSON.stringify(next)).digest('hex').slice(0,16);
            if (revision===params.revision) {
                await new Promise(resolve=>setTimeout(resolve,200));
                data={unchanged:true,revision};
            } else data={...next,revision};
        } else if (method==='project_tools') {
            data = {branch:'main',changes:[],files:params.command==='list'?[{name:'web',directory:true}]:['src/ui.ts']};
            if (params.command.startsWith('pty_')) {
                const p=JSON.parse(params.payload);
                assert.equal(params.mode,'read');
                if(params.command!=='pty_open')assert.equal(p.id,shell.id);
                if(params.command==='pty_open') data={id:shell.id,cursor:0};
                if(params.command==='pty_read') {
                    await new Promise(resolve=>setTimeout(resolve,70));
                    data={data:Buffer.from(shell.output.slice(p.cursor)).toString('base64'),cursor:shell.output.length,exitCode:null};
                }
                if(params.command==='pty_write') {
                    const input=Buffer.from(p.data,'base64').toString();
                    shell.input+=input;
                    if(shell.input.endsWith('pwd\r'))shell.output+='pwd\r\n/workspace\r\n\x1b[32m/workspace\x1b[0m $ ';
                    if(input.includes('\x03'))shell.output+='^C\r\n$ ';
                }
                if(params.command==='pty_close') shell.closed=true;
            }
        } else if (method==='desktop') {
            if (params.command==='folders') data={folders:JSON.parse(params.payload).path ? ['/mnt/drive/projects'] : ['/mnt/drive']};
            if (params.command==='search') data={threads:[example.threads[0]],cursor:''};
            if (params.command==='history') data={turns:[{id:'old',items:[{role:'agent',text:'更早对话'}]}],cursor:''};
            if (params.command==='usage') data={account:{planType:'plus'},rateLimits:{primary:{usedPercent:20,windowDurationMins:300}}};
            if (params.command==='steer') {
                const {thread,task,text}=JSON.parse(params.payload);
                assert.equal(tasks.get(thread)?.task,task);
                tasks.get(thread).items.push({role:'user',text});
            }
        } else if (method==='automation') data={scope:'x',jobs:[],runs:[],now:'09:00',time:'09:00'};
        else if (method==='catalog') data={skills:[],apps:[],plugins:[]};
        else if (method==='send') {
            const target = params.thread || 'new-'+tasks.size;
            if (!params.thread) snapshot.threads.unshift({id:target,title:params.text,updatedAt:today});
            const task = 'task-'+target;
            tasks.set(target,{id:'turn-'+target,thread:target,task,submission:params.submission,
                state:'running',activity:'thinking',steerable:true,items:[{role:'user',text:params.text}]});
            data={task,thread:target};
        } else if (method==='stop') {
            const current=tasks.get(params.thread);
            assert.equal(current.task,params.task);
            stops.push(params.thread);
            current.state='interrupted';
            current.steerable=false;
        }
        return route.fulfill({json:data});
    });
    const snap = async name => { if(process.env.SCREENSHOTS) await page.screenshot({path:path.join(process.env.SCREENSHOTS,name+'.png')}); };
    const btn = name => page.getByRole('button',{name,exact:true}).first();
    const prompt=page.locator('#cx-prompt');
    await page.goto(url);
    await prompt.waitFor();
    assert.equal(await page.locator('#cx-mode option[value="host"]').count(), 0);
    await page.getByText('main',{exact:true}).waitFor();
    await snap('workspace');
    const mode = page.locator('#cx-mode');
    const hint = page.locator('#cx-mode-hint');
    const write = mode.locator('option[value=write]');
    assert.equal(await mode.inputValue(), 'read');
    assert.equal(await hint.isVisible(), false);
    await mode.selectOption('write');
    await prompt.fill('目录权限变化时保留草稿');
    snapshot.canWrite = false;
    await hint.waitFor();
    assert.match(await hint.innerText(), /无法写入此目录.*默认工作区/);
    assert.equal(await mode.inputValue(), 'read');
    assert.ok(await write.isDisabled());
    assert.equal(await prompt.inputValue(), '目录权限变化时保留草稿');
    await hint.getByRole('button', {name:'更改目录'}).click();
    await btn('默认工作区').click();
    assert.equal(await page.locator('#cx-command-value').getAttribute('placeholder'), '默认工作区');
    await page.keyboard.press('Escape');
    snapshot.canWrite = true;
    await hint.waitFor({state:'hidden'});
    assert.equal(await mode.inputValue(), 'read');
    assert.ok(await write.isEnabled());
    await mode.selectOption('write');
    snapshot.project = '/mnt/drive/other';
    await page.locator('.cx-path').filter({hasText:'other'}).waitFor();
    assert.equal(await mode.inputValue(), 'read');
    assert.equal(await prompt.inputValue(), '');
    await mode.selectOption('write');
    await prompt.fill('仅属于另一个项目');
    snapshot = {state:'installed',serverState:'starting',auth:{state:'unknown'}};
    await page.locator('.cx-onboarding').waitFor();
    snapshot = {...structuredClone(example),volume:'/mnt/drive'};
    await prompt.waitFor();
    assert.equal(await mode.inputValue(), 'read');
    assert.equal(await prompt.inputValue(), '');
    await btn('打开项目').click();
    assert.equal(await page.locator('#cx-command-value').getAttribute('placeholder'), '/mnt/drive/codex-istore-runtime/gui/workspace');
    await page.locator('.cx-folders').getByText('drive',{exact:true}).click();
    await page.locator('.cx-folders').getByText('projects',{exact:true}).click();
    assert.equal(await page.locator('#cx-command-value').inputValue(),'/mnt/drive/projects');
    await page.keyboard.press('Escape');
    await prompt.fill('草稿 A');
    await btn('优化项目启动速度').click();
    await page.locator('pre code').waitFor();
    await snap('conversation');
    await btn('加载更早的消息').click();
    await page.getByText('更早对话').waitFor();
    await prompt.fill('草稿 B');
    await btn('新对话').click();
    assert.equal(await prompt.inputValue(),'草稿 A');
    await page.keyboard.press('Control+k');
    await page.locator('.cx-panel-input input').fill('usage');
    await page.keyboard.press('Enter');
    await page.getByText('20%').waitFor();
    await page.keyboard.press('Escape');
    await btn('搜索对话').click();
    await page.locator('.cx-command-panel input').fill('优化');
    await page.locator('.cx-command-panel').getByText('优化项目启动速度').click();
    assert.equal(await prompt.inputValue(),'草稿 B');
    await prompt.fill('@src');
    await page.getByText('src/ui.ts',{exact:true}).click();
    assert.equal(await prompt.inputValue(),'@src/ui.ts ');
    await prompt.press('Enter');
    await btn('停止任务').waitFor();
    await prompt.fill('请先检查测试');
    await prompt.press('Enter');
    await page.locator('article').getByText('请先检查测试').waitFor();
    await btn('新对话').click();
    await prompt.fill('检查打包脚本与依赖');
    await prompt.press('Enter');
    await page.locator('.cx-task-count').getByText('2 / 4').waitFor();
    assert.equal(await page.locator('.cx-running').count(),2);
    await page.locator('article').getByText('检查打包脚本与依赖').waitFor();
    assert.equal(await page.locator('article').getByText('请先检查测试').count(),0);
    await snap('parallel');
    await page.locator('.cx-running .cx-thread').filter({hasText:'优化项目启动速度'}).click();
    await page.locator('article').getByText('请先检查测试').waitFor();
    await btn('停止「检查打包脚本与依赖」中的任务').click();
    await page.locator('.cx-task-count').getByText('1 / 4').waitFor();
    assert.deepEqual(stops,['new-1']);
    await btn('停止任务').click();
    await btn('发送').waitFor();
    assert.deepEqual(stops,['new-1',thread]);
    await btn('文件').click();
    await page.getByText('web',{exact:true}).waitFor();
    assert.equal(await page.locator('.cx-split').count(),1);
    await snap('split');
    await page.locator('.cx-tools').getByRole('button',{name:'终端',exact:true}).click();
    const shellText=page.locator('.xterm-rows');
    await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent.includes('/workspace'));
    assert.ok(await page.evaluate(()=>[...document.querySelectorAll('.xterm style')].every(s=>s.nonce==='test')));
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('pwd');
    await page.keyboard.press('Enter');
    await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent.includes('pwd'));
    await snap('terminal');
    await page.keyboard.press('Control+c');
    await page.waitForFunction(()=>document.querySelector('.xterm-rows')?.textContent.includes('^C'));
    assert.ok(shell.input.includes('pwd\r') && shell.input.includes('\x03'));
    await btn('关闭终端').click();
    await btn('新建终端').waitFor();
    assert.ok(shell.closed);
    assert.ok(await shellText.isVisible());
    await btn('分栏显示').click();
    assert.equal(await page.locator('.cx-split').count(),0);
    await page.keyboard.press('Escape');
    await btn('自动化').click();
    await page.locator('.cx-auto-body button').first().waitFor();
    await page.keyboard.press('Escape');
    await btn('设置').click();
    await page.locator('[aria-label="外观"]').selectOption('dark');
    await page.keyboard.press('Escape');
    await page.reload();
    await prompt.waitFor();
    await snap('dark');
    for(const [width,height] of [[1440,880],[1024,700],[768,720],[667,375],[375,720],[320,568]]) {
        await page.setViewportSize({width,height});
        await page.waitForTimeout(90);
        const result=await page.evaluate(()=>{
            const send = document.querySelector('.cx-send:not([hidden])').getBoundingClientRect();
            return {fits:document.body.scrollWidth<=innerWidth && send.right<=innerWidth && send.bottom<=innerHeight,
                overflow: [...document.querySelectorAll('.cx-input-tools,.cx-chat,.cx-compose-footer')].map(el=>el.scrollWidth-el.clientWidth)};
        });
        if(width===375) await snap('mobile');
        assert.ok(result.fits && result.overflow.every(n=>n<2),width+' '+JSON.stringify(result));
    }
    await btn('显示历史').click();
    await btn('优化项目启动速度').click();
    await page.locator('pre code').waitFor();
    await prompt.fill('/plan');
    await prompt.press('Enter');
    assert.equal(await page.locator('#cx-mode').inputValue(),'read');
    assert.ok(await page.locator('#cx-mode option[value=write]').isDisabled());
    assert.match(await hint.innerText(), /关闭计划模式/);
    assert.ok(await hint.isVisible());
    expire='access';
    await page.locator('.cx-onboarding').waitFor();
    assert.match(await page.locator('.cx-onboarding').innerText(), /重新登录 iStoreOS/);
    assert.equal(await page.locator('article').count(),0);
    for (const [reason, hint] of [['origin', /远程访问域名/], ['csrf', /刷新页面/], ['permission', /没有此操作权限/]]) {
        expire=reason;
        await page.reload();
        await page.locator('.cx-onboarding').waitFor();
        assert.match(await page.locator('.cx-onboarding').innerText(),hint);
        assert.equal(await page.locator('.cx-onboarding a.cx-primary').getAttribute('href'),new URL(url).pathname);
        assert.equal(await page.locator('.cx-onboarding a[href="/cgi-bin/luci/admin/services/codex-istore"]').count(),
            reason === 'origin' ? 1 : 0);
    }
    expire=false;
    await page.locator('.cx-onboarding a.cx-primary').click();
    await prompt.waitFor();
    assert.equal(received.filter(r=>r.method==='send').length,2);
    assert.equal(received.find(r=>r.method==='send').params.mode,'read');
    assert.equal(received.filter(r=>r.method==='desktop'&&r.params.command==='steer').length,1);
    assert.deepEqual(errors,[]);
    console.log('Browser workspace, drafts, search, pagination, parallel sends, xterm input and Ctrl+C, file mentions, steering, task-specific stop, settings, 6 viewport sizes and expired login: OK');
}

async function checkHost(browser) {
    const context = await browser.newContext({viewport:{width:1120,height:780}});
    context.setDefaultTimeout(5000);
    const token = '9'.repeat(32);
    const adminHTML = html.replace('<head>', '<head><meta name="codex-host" content="1">');
    const calls = [], errors = [];
    let active = false, connected = false, busy = true, expired = false;
    context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
    await context.route('**/*', async route => {
        const request = route.request();
        const target = new URL(request.url());
        assert.equal(target.origin, new URL(url).origin);
        if (target.pathname.endsWith('/web'))
            return route.fulfill({contentType:'text/html; charset=utf-8', headers:{'Content-Security-Policy':csp}, body:adminHTML});
        if (/^\/codex-istore\/main\.(js|css)$/.test(target.pathname))
            return route.fulfill({path:path.join(app,'htdocs',target.pathname)});
        if (!target.pathname.endsWith('/api')) return route.fulfill({status:204});
        const body = request.postDataJSON();
        const {method, params, host} = body;
        assert.equal(body.csrf, 'test');
        assert.equal(request.method(), 'POST');
        calls.push(body);
        let data = {};
        if (method === 'host_open') {
            assert.deepEqual(params, {expected:example.project, confirm:'root'});
            assert.equal(host, undefined);
            if (busy) data = {error:'host_busy'};
            else { active = true; data = {host:token}; }
        } else if (method === 'host_close') {
            assert.equal(host, token);
            assert.deepEqual(params, {});
            active = false;
        } else if (host) {
            assert.equal(host, token);
            if (!active || expired) data = {error:'host_expired'};
            else if (method === 'workspace_wait') data = {...example, auth:{state:connected?'connected':'signed_out'},
                project:'/',hostMode:true, threads:[], tasks:[]};
            else if (method === 'login') connected = true;
            else if (method === 'catalog') data = {skills:[]};
            else if (method === 'send' || method === 'project_tools') {
                assert.equal(params.expected, '/');
                assert.equal(params.mode, 'write');
                if (method === 'send') {
                    assert.equal(params.collaboration, 'default');
                    data = {thread:'host-task'};
                } else if (params.command === 'list') data = {files:[{name:'root-example'}]};
                else if (params.command === 'pty_open') data = {id:'tty', cursor:0};
                else if (params.command === 'pty_read') {
                    await new Promise(resolve => setTimeout(resolve, 80));
                    data = {data:'',cursor:0,exitCode:null};
                } else assert.ok(['pty_close','pty_resize'].includes(params.command), params.command);
            } else assert.fail('unexpected host request ' + method);
        } else if (method === 'workspace_wait') data = {...example,canWrite:false};
        else {
            assert.equal(method, 'project_tools');
            assert.equal(params.command, 'status');
            assert.equal(params.mode, 'read');
            data = {branch:'main',changes:[]};
        }
        return route.fulfill({json:data});
    });
    const ordinary = await context.newPage();
    await ordinary.goto(url);
    const picker = ordinary.locator('#cx-mode');
    await picker.waitFor();
    await ordinary.locator('#cx-prompt').fill('普通项目的草稿');
    assert.ok(await picker.locator('option[value=write]').isDisabled());
    const opened = context.waitForEvent('page', {timeout:1200}).catch(() => null);
    await picker.selectOption('host');
    let admin = await opened;
    if (!admin) {
        [admin] = await Promise.all([context.waitForEvent('page'), ordinary.locator('.cx-feedback a').click()]);
    }
    const button = name => admin.getByRole('button', {name,exact:true}).first();
    const enable = button('确认以 root 身份开启');
    await enable.waitFor();
    assert.match(await admin.locator('.cx-onboarding').innerText(), /网络和任意文件/);
    assert.ok(!calls.some(c => c.method === 'host_open'));
    assert.equal(await picker.inputValue(), 'read');
    assert.ok(await admin.evaluate(() => !window.opener));
    await enable.click();
    await admin.getByText(/已有本机控制会话/).waitFor();
    busy = false;
    await enable.click();
    await button('获取设备码').waitFor();
    const bar = admin.locator('.cx-host-bar');
    assert.match(await bar.innerText(), /完整本机控制 · root/);
    assert.match(await bar.innerText(), /90 秒.*30 分钟/);
    await button('获取设备码').click();
    const mode = admin.locator('#cx-mode');
    await mode.waitFor();
    assert.equal(await mode.inputValue(), 'host');
    assert.ok(await mode.isDisabled());
    const prompt = admin.locator('#cx-prompt');
    assert.equal(await prompt.inputValue(), '');
    for (const name of ['计划模式','打开项目','自动化','插件','查看更改'])
        assert.ok(!await button(name).isVisible(), name);
    await prompt.fill('/plan');
    await prompt.press('Enter');
    await admin.getByText(/完整本机控制不支持此命令/).waitFor();
    await button('文件').click();
    await admin.getByText('root-example', {exact:true}).waitFor();
    await admin.locator('.cx-tools').getByRole('button',{name:'终端',exact:true}).click();
    await admin.getByText(/本机 root 终端/).waitFor();
    await admin.keyboard.press('F6');
    await admin.keyboard.press('Escape');
    await admin.locator('.cx-command-panel').waitFor({state:'hidden'});
    await prompt.fill('检查系统状态');
    await prompt.press('Enter');
    await admin.waitForFunction(() => !document.querySelector('#cx-prompt').value);
    assert.ok(calls.some(c => c.method === 'send' && c.host === token));
    assert.ok(!admin.url().includes(token));
    assert.ok(await admin.evaluate(id => !JSON.stringify([localStorage,sessionStorage]).includes(id), token));
    assert.deepEqual(await ordinary.evaluate(() => JSON.parse(localStorage.getItem('cx.projects'))),[example.project]);
    await admin.setViewportSize({width:320,height:600});
    assert.ok(await admin.evaluate(() => document.body.scrollWidth <= innerWidth));
    await button('退出本机控制').click();
    await admin.locator('#cx-mode option[value=read]').waitFor({state:'attached'});
    assert.equal(await mode.inputValue(), 'read');
    assert.equal(await ordinary.locator('#cx-prompt').inputValue(), '普通项目的草稿');
    assert.equal(calls.filter(c => c.method === 'host_close').length, 1);

    admin = await context.newPage();
    await admin.goto(url + '#host');
    await button('确认以 root 身份开启').click();
    await admin.locator('.cx-host-bar').waitFor();
    expired = true;
    await admin.getByText(/本机控制会话已结束/).waitFor();
    assert.equal(await admin.locator('#cx-mode').inputValue(), 'read');
    assert.deepEqual(errors, []);
    await context.close();
}
test('standalone TypeScript workspace in Chromium', { skip: !fs.existsSync(executablePath) && 'Set CHROMIUM to the browser path' }, async()=>{
    const { chromium } = require(process.env.APP_ROOT ? 'playwright-core' : '../web/node_modules/playwright-core');
    const browser=await chromium.launch({executablePath,args:['--no-sandbox','--disable-dev-shm-usage']});
    try {await check(browser); await checkHost(browser);} finally {await browser.close();}
});
