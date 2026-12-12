'use strict';

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { AppServer, profiles, workspace } = require('./app-server');
const { Attachments, imageMount, removeImages } = require('./attachments');

const launcher = '/usr/bin/codex-istore';
const accountName = 'codex-istore';
const volumePattern = /^\/mnt\/[a-zA-Z0-9_.-]+$/;
const requestId = /^[0-9a-f]{32}$/;
const minSpace = 2 * 1024 ** 3;
const responseLimit = 56000;
const limitText = (text, max = 8000) => String(text || '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, max);
const appSlug = name => name.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
const referenceKey = (type, value) => createHash('sha256').update(type + '\0' + value).digest('hex').slice(0, 32);
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));

function fitEntries(entries, budget, textField) {
    const fitted = [];
    for (let entry of entries) {
        if (jsonBytes(entry) + 1 > budget) {
            if (!textField || budget < 200) break;
            const text = Array.from(entry[textField] || '');
            let low = 0, high = text.length;
            while (low < high) {
                const mid = Math.ceil((low + high) / 2);
                if (jsonBytes({ ...entry, [textField]: text.slice(0, mid).join('') + '…' }) + 1 <= budget) low = mid;
                else high = mid - 1;
            }
            entry = { ...entry, [textField]: text.slice(0, low).join('') + '…' };
            if (jsonBytes(entry) + 1 > budget) break;
        }
        fitted.push(entry);
        budget -= jsonBytes(entry) + 1;
    }
    return fitted;
}

function run(args, command = launcher) {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 2500, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function identity() {
    const record = fs.readFileSync('/etc/passwd', 'utf8').split('\n')
        .map(line => line.split(':'))
        .find(fields => fields[0] === accountName);
    const uid = Number(record?.[2]);
    const gid = Number(record?.[3]);
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid < 1 || gid < 1) throw new Error('identity');
    return { uid, gid };
}

function privateDir(dir, owner) {
    try {
        fs.mkdirSync(dir, { mode: 0o700 });
        if (owner.uid !== 0) fs.chownSync(dir, owner.uid, owner.gid);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== owner.uid || stat.gid !== owner.gid || (stat.mode & 0o077) !== 0)
        throw new Error('directory');
}

function provision(release) {
    const user = identity();
    const state = path.join(path.dirname(release), 'gui');
    // The parent must let the unprivileged process traverse to its home and project,
    // while only root can replace either entry.
    try {
        fs.mkdirSync(state, { mode: 0o755 });
        fs.chmodSync(state, 0o755);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const parent = fs.lstatSync(state);
    const mount = fs.statSync(path.dirname(path.dirname(release)));
    if (!parent.isDirectory() || parent.uid !== 0 || (parent.mode & 0o022) !== 0 ||
        (parent.mode & 0o001) === 0 || (mount.mode & 0o001) === 0)
        throw new Error('directory');
    const home = path.join(state, 'home');
    const project = path.join(state, 'workspace');
    const images = path.join(state, 'uploads');
    privateDir(home, user);
    privateDir(project, user);
    try {
        fs.mkdirSync(images, { mode: 0o700 });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const imageStat = fs.lstatSync(images);
    if (!imageStat.isDirectory() || imageStat.uid !== 0 || (imageStat.mode & 0o027) !== 0)
        throw new Error('directory');
    if (imageStat.gid !== user.gid) fs.chownSync(images, 0, user.gid);
    if ((imageStat.mode & 0o777) !== 0o750) fs.chmodSync(images, 0o750);
    removeImages(images, fs.readdirSync(images));
    return { home, project, user, images, selection: path.join(state, 'project-path') };
}

function projectDirectory(requested, prepared) {
    if (!requested || requested === prepared.project)
        return { project: prepared.project, cwd: workspace, canWrite: true };
    const mount = requested.split('/').slice(0, 3).join('/');
    const state = path.dirname(prepared.project);
    const runtime = path.dirname(state);
    if (requested.length > 1024 || /[\u0000-\u001f\u007f"\\]/.test(requested) ||
        !volumePattern.test(mount) || requested === mount || requested === '/mnt/.' || requested === '/mnt/..' ||
        requested === runtime || requested.startsWith(runtime + '/') || runtime.startsWith(requested + '/') ||
        fs.realpathSync(requested) !== requested)
        throw new Error('project');
    const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map(line =>
        line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))));
    if (!mounts.includes(mount) || mounts.some(item => item.startsWith(requested + '/') ||
        (item.startsWith(mount + '/') && (item === requested || requested.startsWith(item + '/')))))
        throw new Error('project');
    for (let dir = path.dirname(requested); dir !== '/'; dir = path.dirname(dir)) {
        const stat = fs.statSync(dir);
        if (stat.uid !== 0 || ((stat.mode & 0o022) !== 0 && !(dir === '/mnt' && (stat.mode & 0o1000))))
            throw new Error('project');
    }
    const stat = fs.statSync(requested);
    if (!stat.isDirectory()) throw new Error('project');
    const access = mode => spawnSync('/bin/busybox', ['test', mode, requested], {
        ...prepared.user, cwd: '/', timeout: 1500, stdio: 'ignore'
    }).status === 0;
    if (!access('-r') || !access('-x')) throw new Error('project');
    return {
        project: requested,
        cwd: requested,
        canWrite: access('-w')
    };
}

function storage() {
    const status = JSON.parse(run(['status']));
    const release = status.state === 'installed' ? run(['location']) : '';
    const volume = release ? path.dirname(path.dirname(release)) : '';
    const volumes = status.state !== 'unsupported' && status.state !== 'installed'
        ? run(['volumes']).split('\n').flatMap(line => {
            const [mount, reuse] = line.split('\t');
            if (!volumePattern.test(mount)) return [];
            try {
                const fsInfo = fs.statfsSync(mount);
                const free = fsInfo.bavail * fsInfo.bsize;
                return [{ mount, free, eligible: reuse === '1' || free >= minSpace }];
            } catch {
                return [];
            }
        }).sort((a, b) => Number(b.eligible) - Number(a.eligible) || b.free - a.free || a.mount.localeCompare(b.mount))
        : [];
    return { status, release, volume, volumes };
}

function message(item) {
    if (item.type === 'userMessage') {
        const text = item.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
        const images = item.content.filter(part => part.type === 'image' || part.type === 'localImage').length;
        return { role: 'user', text: limitText(text), ...(images ? { images } : {}) };
    }
    if (item.type === 'agentMessage') return { role: 'agent', text: limitText(item.text) };
    if (item.type === 'exitedReviewMode') return { role: 'agent', text: limitText(item.review) };
    return null;
}

function activity(item) {
    const entry = (kind, title) => ({
        id: item.id, kind, title: limitText(title, kind === 'reasoning' ? 2500 : 420),
        status: typeof item.status === 'string' ? limitText(item.status, 30) : ''
    });
    switch (item.type) {
        case 'reasoning': return entry('reasoning', item.summary?.join('\n\n'));
        case 'commandExecution': return entry('command', item.command);
        case 'fileChange': return entry('files', (item.changes || []).slice(0, 5).map(change => change.path).join('\n'));
        case 'mcpToolCall': return entry('tool', [item.server, item.tool].filter(Boolean).join(' · '));
        case 'dynamicToolCall': return entry('tool', [item.namespace, item.tool].filter(Boolean).join(' · '));
        case 'collabAgentToolCall': return entry('agent', item.tool);
        case 'webSearch': return entry('search', item.query);
        case 'plan': return entry('plan', item.text);
        case 'contextCompaction': return { id: item.id, kind: 'compaction', title: '' };
        default: return null;
    }
}

function recordActivity(turn, entry) {
    if (!entry?.title && entry?.kind !== 'compaction') return;
    turn.trace ??= [];
    const index = turn.trace.findIndex(item => item.id === entry.id);
    if (index === -1) turn.trace.push(entry);
    else turn.trace[index] = entry;
    if (turn.trace.length > 12) turn.trace.shift();
}

function inputQuestions(questions) {
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 3) return null;
    const ids = new Set();
    const result = [];
    for (const entry of questions) {
        if (typeof entry?.id !== 'string' || !entry.id || entry.id.length > 128 || ids.has(entry.id) ||
            typeof entry.question !== 'string' || !entry.question.trim() ||
            (entry.options != null && (!Array.isArray(entry.options) || entry.options.length > 5))) return null;
        const options = entry.options || [];
        if (options.some(item => typeof item?.label !== 'string' || !item.label.trim() || item.label.length > 240))
            return null;
        ids.add(entry.id);
        result.push({
            id: entry.id,
            header: limitText(entry.header, 70),
            question: limitText(entry.question, 340),
            other: entry.isOther === true || !options.length,
            secret: entry.isSecret === true,
            options: options.map(item => ({
                value: item.label, label: limitText(item.label, 75), description: limitText(item.description, 100)
            }))
        });
    }
    return result;
}

class Workspace {
    constructor({ detect = storage, prepare = provision, Server = AppServer, install } = {}) {
        this.detect = detect;
        this.prepare = prepare;
        this.Server = Server;
        this.install = install || (volume => spawn(launcher, ['install', volume], {
            detached: true,
            stdio: ['ignore', 'ignore', 'pipe']
        }));
        this.installState = 'idle';
        this.serverState = 'idle';
        this.threads = [];
        this.archived = [];
        this.forks = new Set();
        this.history = new Map();
        this.auth = { state: 'unknown' };
        this.attachments = new Attachments();
        this.models = [];
        this.modelState = '';
        this.submissions = new Map();
        this.listEpoch = 0;
        this.archiveEpoch = 0;
        this.clearCatalog();
        this.cwd = workspace;
    }

    refresh(force) {
        if (!force && Date.now() - this.checked < 2500) return;
        const disk = this.detect();
        this.checked = Date.now();
        if (this.disk?.release !== disk.release) {
            const old = this.server;
            this.server = null;
            old?.close();
            this.releaseImages(this.current);
            this.attachments.staged.clear();
            this.submissions.clear();
            this.clearModels();
            this.serverState = 'idle';
            this.threads = [];
            this.archived = [];
            this.forks.clear();
            this.history.clear();
            this.current = null;
            this.loaded = null;
            this.project = '';
            this.pendingDirectory = null;
            this.projectError = false;
            this.forceDefault = false;
            this.cwd = workspace;
            this.clearCatalog();
            this.auth = { state: 'unknown' };
            this.loginId = null;
            this.reconnectDelay = 0;
        }
        this.disk = disk;
    }

    connect() {
        if (this.closing || !this.disk.release || (this.serverState !== 'idle' &&
            !(this.serverState === 'failed' && this.reconnectAt <= Date.now()))) return;
        this.serverState = 'starting';
        let server;
        try {
            const prepared = this.prepared = this.prepare(this.disk.release);
            const { home, user, images, selection } = prepared;
            this.forkIndex = selection && path.join(path.dirname(selection), 'fork-ids.json');
            if (this.forkIndex) {
                try {
                    const ids = JSON.parse(fs.readFileSync(this.forkIndex, 'utf8'));
                    this.forks = new Set(ids.filter(id => /^[\da-f-]{36}$/.test(id)).slice(0, 25));
                } catch {}
            }
            let directory = this.pendingDirectory || projectDirectory('', prepared);
            this.projectFallback = this.forceDefault;
            if (!this.pendingDirectory && !this.forceDefault && selection && fs.existsSync(selection)) {
                try { directory = projectDirectory(fs.readFileSync(selection, 'utf8'), prepared); }
                catch { this.projectFallback = true; }
            }
            this.project = directory.project;
            this.cwd = directory.cwd;
            this.canWrite = directory.canWrite;
            this.imageDirectory = images;
            this.imageGroup = user.gid;
            server = new this.Server(this.disk.release, home, directory.project, user, images, directory);
        } catch {
            this.serverState = 'storage';
            if (this.pendingDirectory) this.recoverProject();
            return;
        }
        this.server = server;
        server.on('notification', (method, params) => {
            if (this.server === server) this.notify(method, params);
        });
        server.on('user-input', (id, params) => this.requestUserInput(server, id, params));
        server.once('closed', () => {
            if (this.server !== server) return;
            this.server = null;
            this.loaded = null;
            this.auth = { state: 'unknown' };
            this.serverState = 'failed';
            this.reconnectDelay = Math.min((this.reconnectDelay || 1000) * 2, 30000);
            this.reconnectAt = Date.now() + this.reconnectDelay;
            this.clearModels();
            this.clearCatalog();
            if (this.active()) this.finish(this.current, 'failed', 'server');
            if (this.pendingDirectory) this.recoverProject();
        });
        server.initialize().then(async () => {
            if (this.server !== server) return;
            const account = await server.request('account/read', { refreshToken: false });
            if (this.server !== server) return;
            if (this.pendingDirectory) {
                const selection = this.prepared.selection;
                const temporary = selection + '.tmp';
                fs.writeFileSync(temporary, this.cwd === workspace ? '' : this.project, { mode: 0o600 });
                fs.renameSync(temporary, selection);
                this.pendingDirectory = null;
                this.projectFallback = this.forceDefault = false;
            }
            this.auth = { state: account.account?.type === 'chatgpt' ? 'connected' : 'signed_out' };
            this.serverState = 'ready';
            this.reconnectDelay = 0;
            if (this.auth.state === 'connected') this.installedPlugins(server, this.cwd);
            if (this.authorizeAfterSetup) {
                this.authorizeAfterSetup = false;
                this.authorize();
            }
            this.listThreads();
        }).catch(error => {
            if (this.server !== server) return;
            const switching = !!this.pendingDirectory;
            server.close();
            if (!switching && error.message === 'sandbox') {
                if (this.cwd === workspace) this.serverState = 'sandbox';
                else {
                    this.forceDefault = true;
                    this.serverState = 'idle';
                    this.connect();
                }
            }
        });
    }

    listThreads() {
        const server = this.server;
        if (!server || this.auth.state !== 'connected') return;
        const epoch = ++this.listEpoch;
        server.request('thread/list', { limit: 25, sortKey: 'updated_at' }).then(async result => {
            if (this.server !== server || this.auth.state !== 'connected' || epoch !== this.listEpoch) return;
            // Codex persists forks before they have their own first prompt, but
            // the pinned release omits those forks from the active listing.
            const seen = new Set(result.data.map(thread => thread.id));
            const missing = [...this.forks].filter(id => !seen.has(id));
            const recovered = await Promise.allSettled(missing.map(threadId =>
                server.request('thread/read', { threadId, includeTurns: false }, 2500)));
            if (this.server !== server || this.auth.state !== 'connected' || epoch !== this.listEpoch) return;
            const forks = recovered.flatMap(entry => {
                const thread = entry.value?.thread;
                return thread?.path && !thread.path.includes('/archived_sessions/') ? [thread] : [];
            });
            this.threads = result.data.concat(forks).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 25).map(thread => ({
                id: thread.id,
                title: limitText(thread.name || thread.preview, 100)
            }));
        }).catch(() => {});
    }

    clearModels() {
        this.models = [];
        this.modelState = '';
        this.modelRefreshAt = 0;
        this.modelRequest = null;
    }

    refreshModels() {
        if (!this.server || this.modelRequest || this.modelRefreshAt > Date.now()) return;
        const server = this.server;
        this.modelState = 'loading';
        const request = this.modelRequest = server.request('model/list', { limit: 100, includeHidden: false });
        request.then(result => {
            if (this.modelRequest !== request) return;
            this.models = result.data.filter(model => !model.hidden && typeof model.model === 'string').map(model => ({
                id: model.model,
                name: limitText(model.displayName || model.model, 90),
                efforts: (model.supportedReasoningEfforts || []).map(option => option.reasoningEffort),
                effort: model.defaultReasoningEffort,
                image: !model.inputModalities || model.inputModalities.includes('image'),
                default: !!model.isDefault
            }));
            this.modelState = 'ready';
            this.modelRefreshAt = Date.now() + 5 * 60 * 1000;
        }).catch(() => {
            if (this.modelRequest !== request) return;
            this.modelState = 'unavailable';
            this.modelRefreshAt = Date.now() + 10000;
        }).finally(() => {
            if (this.modelRequest === request) this.modelRequest = null;
        });
    }

    knownThread(id) {
        return typeof id === 'string' && id.length > 0 &&
            (id === this.current?.thread || this.threads.some(thread => thread.id === id));
    }

    changeProject(requested) {
        if (this.auth.state !== 'connected') return { error: 'signed_out' };
        if (this.active() || this.mutation) return { error: 'busy' };
        try {
            const directory = projectDirectory(requested.trim(), this.prepared);
            if (directory.project === this.project && directory.canWrite === this.canWrite && !this.projectFallback) return {};
            this.pendingDirectory = directory;
            this.projectError = false;
        } catch {
            return { error: 'project' };
        }
        const server = this.server;
        this.server = null;
        this.loaded = null;
        this.serverState = 'idle';
        this.clearCatalog();
        server.close();
        this.connect();
        return {};
    }

    recoverProject() {
        this.pendingDirectory = null;
        this.projectError = true;
        this.serverState = 'idle';
        this.connect();
    }

    sameProject(expected) {
        return expected ? expected === this.project : this.cwd === workspace;
    }

    rememberFork(id) {
        this.forks.delete(id);
        this.forks = new Set([id, ...this.forks].slice(0, 25));
        this.saveForks();
    }

    saveForks() {
        if (!this.forkIndex) return;
        try {
            const temporary = this.forkIndex + '.tmp';
            fs.writeFileSync(temporary, JSON.stringify([...this.forks]), { mode: 0o600 });
            fs.renameSync(temporary, this.forkIndex);
        } catch {}
    }

    forgetThread(id) {
        this.listEpoch++;
        this.archiveEpoch++;
        if (this.forks.delete(id)) this.saveForks();
        this.threads = this.threads.filter(thread => thread.id !== id);
        this.archived = this.archived.filter(thread => thread.id !== id);
        this.history.delete(id);
        if (this.loaded === id) this.loaded = null;
        if (this.current?.thread === id) {
            this.releaseImages(this.current);
            this.current = null;
        }
    }

    async threadAction(command, threadId, value = '', expected = '') {
        if (this.auth.state !== 'connected') return { error: 'signed_out' };
        if (this.active() || this.mutation) return { error: 'busy' };
        const archived = this.archived.some(thread => thread.id === threadId);
        if (!this.knownThread(threadId) && !(archived && ['delete', 'unarchive'].includes(command))) return { error: 'invalid' };
        if (['fork', 'compact', 'review'].includes(command) && !this.sameProject(expected))
            return { error: 'project_changed' };
        const server = this.server;
        this.mutation = true;
        try {
            if (command === 'delete' || command === 'archive') {
                await server.request('thread/' + command, { threadId });
                this.forgetThread(threadId);
            } else if (command === 'unarchive' && archived) {
                const { thread } = await server.request('thread/unarchive', { threadId });
                if (thread?.forkedFromId) this.rememberFork(threadId);
                this.archiveEpoch++;
                this.archived = this.archived.filter(thread => thread.id !== threadId);
            } else if (command === 'rename' && value.trim() && Buffer.byteLength(value.trim()) <= 160) {
                await server.request('thread/name/set', { threadId, name: value.trim() });
            } else if (command === 'fork') {
                const result = await server.request('thread/fork', {
                    threadId, cwd: this.cwd, approvalPolicy: 'never', permissions: profiles.read, excludeTurns: true
                });
                const thread = result.thread;
                this.rememberFork(thread.id);
                this.threads.unshift({ id: thread.id, title: limitText(thread.name || thread.preview, 100) });
                this.listThreads();
                return { thread: thread.id };
            } else if (command === 'compact' || command === 'review') {
                return await this.startThreadTask(server, command, threadId);
            } else {
                return { error: 'invalid' };
            }
            this.listThreads();
            return {};
        } catch (error) {
            if (error.message === 'timeout') server.close();
            if (command === 'delete' && error.message.includes('forked history still references')) return { error: 'delete_forked' };
            return { error: command === 'delete' ? 'delete' : 'command' };
        } finally {
            this.mutation = false;
        }
    }

    async startThreadTask(server, command, thread) {
        const options = { cwd: this.cwd, approvalPolicy: 'never', permissions: profiles.read };
        if (command === 'review') {
            const repo = await server.request('command/exec', {
                cwd: this.cwd, permissionProfile: profiles.read,
                command: ['/usr/bin/git', 'rev-parse', '--is-inside-work-tree'], timeoutMs: 3000
            }, 4500);
            if (repo.exitCode !== 0 || repo.stdout.trim() !== 'true') return { error: 'review_project' };
        }
        await this.loadThread(server, thread, options);
        await server.request('thread/settings/update', { ...options, threadId: thread });
        const current = this.current = {
            task: randomUUID(), thread, id: '', state: 'running', activity: command, items: [{ role: 'user', text: '/' + command }]
        };
        try {
            if (command === 'compact') await server.request('thread/compact/start', { threadId: thread });
            else {
                const result = await server.request('review/start', { threadId: thread, target: { type: 'uncommittedChanges' }, delivery: 'inline' });
                current.id ||= result.turn.id;
            }
        } catch (error) {
            this.finish(current, 'failed', 'command');
            throw error;
        }
        return {};
    }

    clearCatalog() {
        this.catalogEpoch = randomUUID();
        this.nativeCatalog = { skills: null, apps: null, plugins: new Map(), references: new Map() };
        this.catalogRequests = new Map();
    }

    installedPlugins(server, cwd) {
        if (this.installedDiscovery?.server === server) return this.installedDiscovery;
        const discovery = { server, loading: true };
        discovery.request = Promise.resolve().then(() => server.request('plugin/installed', { cwds: [cwd] }, 4050))
            .finally(() => { discovery.loading = false; });
        discovery.request.catch(() => {
            if (this.installedDiscovery === discovery) this.installedDiscovery = null;
        });
        this.installedDiscovery = discovery;
        return discovery;
    }

    async pluginAction(command, key, expected) {
        if (this.auth.state !== 'connected') return { error: 'signed_out' };
        if (this.active() || this.mutation) return { error: 'busy' };
        if (!this.sameProject(expected)) return { error: 'project_changed' };
        const server = this.server;
        this.mutation = true;
        try {
            if (command === 'add_marketplace') {
                await server.request('marketplace/add', { source: this.cwd });
                return {};
            }
            const entry = this.nativeCatalog?.plugins.get(key);
            if (!entry) return { error: 'catalog' };
            const { plugin, market } = entry;
            if (command === 'install' && !plugin.installed && plugin.installPolicy !== 'NOT_AVAILABLE') {
                const result = await server.request('plugin/install', {
                    marketplacePath: market.path || null,
                    remoteMarketplaceName: market.path ? null : market.name,
                    pluginName: plugin.name
                });
                return { appsNeedingAuth: (result.appsNeedingAuth || []).length };
            }
            if (command === 'remove' && plugin.installed) {
                await server.request('plugin/uninstall', { pluginId: plugin.id });
                return {};
            }
            if (['enable', 'disable'].includes(command) && plugin.installed && /^[\w@-]+$/.test(plugin.id)) {
                await server.request('config/value/write', {
                    keyPath: 'plugins.' + plugin.id + '.enabled', value: command === 'enable', mergeStrategy: 'upsert'
                });
                return {};
            }
            return { error: 'invalid' };
        } catch {
            return { error: command === 'add_marketplace' ? 'marketplace' : 'plugin' };
        } finally {
            this.installedDiscovery = null;
            this.clearCatalog();
            this.mutation = false;
        }
    }

    catalog(kind = 'skills') {
        if (this.auth.state !== 'connected') return Promise.resolve({ error: 'signed_out' });
        if (kind === 'archived') return this.listArchived();
        if (kind === 'mcp') return this.server.request('mcpServerStatus/list', { detail: 'toolsAndAuthOnly', limit: 40 }, 4500)
            .then(result => ({ mcp: fitEntries(result.data.map(item => ({
                name: limitText(item.name, 100), auth: item.authStatus, tools: Object.keys(item.tools || {}).length
            })), 6000) })).catch(() => ({ error: 'catalog' }));
        if (kind === 'mention') return Promise.all([this.catalog('skills'), this.catalog('apps')]).then(([skills, apps]) =>
            skills.version && apps.version && skills.version !== apps.version ? { error: 'catalog' } : {
                version: skills.version || apps.version, skills: skills.skills, apps: apps.apps,
                skillErrors: !!(skills.error || skills.skillErrors), appErrors: !!(apps.error || apps.appErrors)
            });
        if (!['skills', 'plugins', 'apps'].includes(kind)) return Promise.resolve({ error: 'invalid' });
        if (this.catalogRequests.has(kind)) return this.catalogRequests.get(kind);
        const server = this.server;
        const discovery = this.installedDiscovery;
        if (kind === 'skills' && discovery?.server === server && discovery.loading)
            return discovery.request.catch(() => {}).then(() => this.catalog(kind));
        const epoch = this.catalogEpoch;
        const request = this.readCatalog(server, kind, this.cwd).then(result => {
            if (this.server !== server || this.auth.state !== 'connected' || epoch !== this.catalogEpoch)
                return { error: 'catalog' };
            this.nativeCatalog[kind] = result.native;
            if (kind !== 'plugins') this.indexReferences();
            return { version: epoch, ...result.display };
        }).catch(() => ({ error: 'catalog' })).finally(() => {
            if (this.catalogRequests.get(kind) === request) this.catalogRequests.delete(kind);
        });
        this.catalogRequests.set(kind, request);
        return request;
    }

    async listArchived() {
        const server = this.server;
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const epoch = this.archiveEpoch;
                const result = await server.request('thread/list', { archived: true, limit: 25, sortKey: 'updated_at' }, 2300);
                if (this.server !== server || this.auth.state !== 'connected') break;
                if (epoch !== this.archiveEpoch) continue;
                this.archived = result.data.map(thread => ({ id: thread.id, title: limitText(thread.name || thread.preview, 100) }));
                return { archived: this.archived };
            }
        } catch {}
        return { error: 'catalog' };
    }

    async readCatalog(server, kind, cwd) {
        if (kind === 'skills') {
            const result = await server.request('skills/list', { cwds: [cwd], forceReload: true }, 1450);
            const scope = result.data.find(entry => entry.cwd === cwd) || result.data[0];
            const skills = (scope?.skills || []).filter(skill => skill.enabled && skill.name && skill.path);
            const entries = skills.map(skill => ({
                key: referenceKey('skill', skill.path), name: limitText(skill.name, 110),
                description: limitText(skill.shortDescription || skill.description, 150),
                plugin: limitText(skill.pluginId, 100)
            }));
            let shown = fitEntries(entries, 44000);
            if (shown.length < entries.length)
                shown = fitEntries(entries.map(item => ({ ...item, description: limitText(item.description, 60) })), 44000);
            if (shown.length < entries.length)
                shown = fitEntries(entries.map(item => ({ ...item, description: '' })), 44000);
            return {
                native: skills,
                display: { skills: shown, skillErrors: !scope || !!scope.errors?.length || shown.length < skills.length }
            };
        }
        if (kind === 'apps') {
            const result = await server.request('app/installed', {}, 4500);
            const apps = result.apps.filter(app => app.enabled && app.callable && app.id)
                .map(app => ({ id: app.id, name: app.runtimeName || app.id }));
            return {
                native: apps, display: { apps: fitEntries(apps.map(app => ({
                    key: referenceKey('app', app.id), name: limitText(app.name, 90), slug: appSlug(app.name)
                })), 10000) }
            };
        }
        const cwds = [cwd];
        // Listing every remote marketplace returns full-size icon assets in this
        // Codex release. Only fetch the local inventory and installed remote entries.
        const results = await Promise.allSettled([
            server.request('plugin/list', { cwds, marketplaceKinds: ['local'] }, 4800),
            this.installedPlugins(server, cwd).request
        ]);
        if (results.every(result => result.status === 'rejected')) throw new Error('catalog');
        const entries = new Map();
        for (const result of results) {
            for (const market of result.value?.marketplaces || []) {
                for (const plugin of market.plugins) {
                    const key = referenceKey('plugin', market.name + '\0' + plugin.id);
                    if (!entries.has(key) || !entries.get(key).market.path)
                        entries.set(key, { market, plugin });
                }
            }
        }
        const plugins = Array.from(entries.entries()).sort((a, b) => Number(b[1].plugin.installed) - Number(a[1].plugin.installed))
            .map(([key, { market, plugin }]) => ({
                key, market: limitText(market.interface?.displayName || market.name, 90),
                name: limitText(plugin.interface?.displayName || plugin.name, 90),
                installed: plugin.installed, enabled: plugin.enabled,
                canInstall: plugin.installPolicy === 'AVAILABLE' || plugin.installPolicy === 'INSTALLED_BY_DEFAULT',
                canToggle: /^[\w@-]+$/.test(plugin.id)
            }));
        const pluginErrors = results.some(result => result.status === 'rejected' || result.value?.marketplaceLoadErrors?.length);
        return { native: entries, display: { plugins: fitEntries(plugins, 18000), pluginErrors } };
    }

    indexReferences() {
        const { skills, apps } = this.nativeCatalog;
        this.nativeCatalog.references = new Map((skills || []).map(skill => [referenceKey('skill', skill.path),
            { type: 'skill', name: skill.name, path: skill.path }]).concat((apps || []).map(app =>
            [referenceKey('app', app.id), { type: 'mention', name: app.name, path: 'app://' + app.id }])));
    }

    loadHistory(id) {
        const server = this.server;
        const entry = { loading: true, turns: this.history.get(id)?.turns || [] };
        this.cacheHistory(id, entry);
        server.request('thread/turns/list', { threadId: id, itemsView: 'full', limit: 8 }).then(result => {
            const stored = result.data.reverse().map(turn => ({
                id: turn.id,
                state: turn.status,
                items: turn.items.map(message).filter(Boolean).filter(item => item.text || item.images).slice(-6),
                trace: turn.items.map(activity).filter(item => item?.title || item?.kind === 'compaction').slice(-12)
            }));
            const pending = entry.turns.filter(turn => turn.pending && !stored.some(item => item.id === turn.id));
            entry.turns = stored.concat(pending).slice(-8);
        }).catch(() => {
            entry.error = 'history';
            entry.retryAt ??= Date.now() + 8000;
        }).finally(() => {
            entry.loading = false;
        });
    }

    cacheHistory(id, entry) {
        this.history.set(id, entry);
        if (this.history.size > 25) this.history.delete(this.history.keys().next().value);
    }

    snapshot(thread, session) {
        this.connect();
        this.attachments.prune();
        const connected = this.auth.state === 'connected';
        if (connected && this.serverState === 'ready') this.refreshModels();
        const current = connected ? this.current : null;
        const threads = connected ? this.threads.slice() : [];
        if (current?.thread && !threads.some(item => item.id === current.thread))
            threads.unshift({ id: current.thread, title: limitText(current.items[0].text, 100) });
        const selected = connected && this.knownThread(thread) ? thread : '';
        const cached = this.history.get(selected);
        if (selected && this.serverState === 'ready' && (!cached || (!cached.loading && cached.retryAt <= Date.now())) &&
            (current?.thread !== selected || this.loaded !== null))
            this.loadHistory(selected);
        const history = this.history.get(selected);
        const visible = current && (current.thread === selected || !current.thread || (!thread && this.active()));
        const input = current?.state === 'running' ? current.inputRequests?.values().next().value : null;
        const response = {
            ...this.disk.status,
            volumes: this.disk.volumes.slice(0, 25),
            volume: this.disk.volume,
            project: this.project,
            canWrite: this.canWrite,
            projectFallback: this.projectFallback,
            projectError: this.projectError,
            catalogVersion: this.catalogEpoch,
            installState: this.installState,
            serverState: this.serverState,
            auth: this.auth,
            models: connected ? fitEntries(this.models, 8500) : [],
            modelState: connected ? this.modelState : '',
            threads: fitEntries(threads, 10000),
            turns: [],
            historyState: history?.loading ? 'loading' : history?.error || '',
            current: current ? {
                task: current.task,
                ...(session && session === current.session ? { submission: current.submission } : {}),
                thread: current.thread,
                id: current.id,
                state: current.state,
                activity: current.activity,
                waitingForInput: !!input,
                inputRequest: visible && input ? {
                    token: input.token,
                    questions: input.questions.map(({ header, question, other, secret, options }) => ({
                        header, question, other, secret, options: options.map(({ label, description }) => ({ label, description }))
                    }))
                } : undefined,
                trace: visible ? fitEntries((current.trace || []).slice().reverse(), input ? 2500 : 6500, 'title').reverse() : [],
                error: current.error,
                items: visible
                    ? fitEntries(current.items.slice(0, 1), 5500, 'text').concat(
                        fitEntries(current.items.slice(1).slice(-3).reverse(), 13500, 'text').reverse())
                    : []
            } : null
        };
        // Keep the complete response within the transport budget, including JSON escaping.
        let budget = responseLimit - jsonBytes(response);
        for (const turn of (history?.turns || []).slice().reverse()) {
            if (turn.id === current?.id) continue;
            const items = fitEntries(turn.items.slice().reverse(), budget - 200, 'text').reverse();
            const trace = fitEntries((turn.trace || []).slice().reverse(), Math.min(3500, budget - jsonBytes(items) - 200), 'title').reverse();
            if (!items.length && !trace.length) break;
            const display = { id: turn.id, state: turn.state, items, trace };
            response.turns.unshift(display);
            budget -= jsonBytes(display) + 1;
        }
        return response;
    }

    setup(requested) {
        if (this.installChild) return {};
        if (this.disk.status.state === 'installed') {
            if (['failed', 'storage', 'sandbox'].includes(this.serverState)) this.serverState = 'idle';
            this.connect();
            return {};
        }
        const preferred = requested || (this.disk.status.state === 'missing' ? this.disk.volumes.find(item => item.eligible)?.mount : '');
        const volume = this.disk.volumes.find(item => item.mount === preferred && item.eligible);
        if (!volume) return { error: 'volume' };
        this.installState = 'download';
        const child = this.installChild = this.install(volume.mount);
        child.stderr.setEncoding('utf8').on('data', chunk => {
            for (const [label, phase] of [['Verifying', 'verify'], ['Extracting', 'extract'], ['Registering', 'prepare']]) {
                if (chunk.includes(label)) this.installState = phase;
            }
        });
        child.once('error', () => { this.installState = 'failed'; });
        child.once('close', code => {
            this.installChild = null;
            this.installState = code === 0 ? 'idle' : 'failed';
            this.authorizeAfterSetup = code === 0;
            try {
                this.refresh(true);
                this.connect();
            } catch {
                this.installState = 'failed';
            }
        });
        return {};
    }

    authorize() {
        if (this.auth.state !== 'signed_out') return {};
        const server = this.server;
        this.installedDiscovery = null;
        this.auth = { state: 'starting' };
        server.request('account/login/start', { type: 'chatgptDeviceCode' }).then(result => {
            if (this.server !== server || this.auth.state !== 'starting') return;
            const url = new URL(result.verificationUrl);
            if (url.origin !== 'https://auth.openai.com' || url.username || url.password ||
                !/^\/codex\/device\/?$/.test(url.pathname) || !/^[a-zA-Z0-9-]{4,24}$/.test(result.userCode))
                throw new Error('url');
            this.auth = { state: 'code', code: result.userCode, url: url.href };
            this.loginId = result.loginId;
        }).catch(() => {
            if (this.server === server && this.auth.state === 'starting')
                this.auth = { state: 'signed_out', error: 'login' };
        });
        return {};
    }

    cancelLogin() {
        if (this.auth.state !== 'code') return {};
        const server = this.server;
        const loginId = this.loginId;
        this.auth = { state: 'cancelling' };
        server.request('account/login/cancel', { loginId }).then(async result => {
            // If the login ended just as Cancel was pressed, check whether it
            // finished signing in before discarding its completion event.
            const account = result.status === 'notFound' ? await server.request('account/read', { refreshToken: false }) : null;
            if (this.server !== server || this.auth.state !== 'cancelling') return;
            this.loginId = null;
            this.auth = { state: account?.account?.type === 'chatgpt' ? 'connected' : 'signed_out' };
            if (this.auth.state === 'connected') {
                this.installedPlugins(server, this.cwd);
                this.listThreads();
            }
        }).catch(() => {
            if (this.server === server && this.auth.state === 'cancelling')
                this.auth = { state: 'signed_out', error: 'login' };
        });
        return {};
    }

    logout() {
        if (this.active() || this.mutation) return { error: 'busy' };
        if (this.auth.state !== 'connected') return {};
        const server = this.server;
        this.auth = { state: 'signing_out' };
        server.request('account/logout', {}).then(() => {
            if (this.server === server) {
                this.auth = { state: 'signed_out' };
                this.clearModels();
                this.clearCatalog();
                this.attachments.staged.clear();
                this.submissions.clear();
            }
        }).catch(() => {
            if (this.server === server) this.auth = { state: 'connected', error: 'logout' };
        });
        return {};
    }

    active() {
        return this.current?.state === 'running' || this.current?.state === 'stopping';
    }

    send({ thread, text, mode, model = '', effort = '', images = '[]', session, submission = '',
        expected = '', references = '[]', collaboration = '' }) {
        if (this.auth.state !== 'connected') return { error: 'signed_out' };
        if (submission && (!requestId.test(submission) || !requestId.test(session))) return { error: 'invalid' };
        const key = submission ? session + submission : '';
        const now = Date.now();
        for (const [id, expiry] of this.submissions)
            if (expiry <= now) this.submissions.delete(id);
        if (this.submissions.has(key)) return {};
        if (this.active() || this.mutation) return { error: 'busy' };
        if (!this.sameProject(expected)) return { error: 'project_changed' };
        if (typeof text !== 'string' || Buffer.byteLength(text) > 12000 ||
            !['', 'default', 'plan'].includes(collaboration) ||
            !Object.hasOwn(profiles, mode) || (thread !== '' && !this.knownThread(thread)))
            return { error: 'invalid' };
        if (mode === 'write' && this.canWrite === false) return { error: 'project_readonly' };
        let ids, refs;
        try { ids = JSON.parse(images); } catch { return { error: 'image' }; }
        try { refs = JSON.parse(references); } catch { return { error: 'invalid' }; }
        if (!Array.isArray(refs) || refs.length > 12 || refs.some(ref => typeof ref !== 'string' || !requestId.test(ref)))
            return { error: 'invalid' };
        if (refs.some(ref => !this.nativeCatalog?.references.has(ref))) return { error: 'catalog' };
        if (!Array.isArray(ids) || ids.length > 3 || new Set(ids).size !== ids.length ||
            ids.some(id => typeof id !== 'string' || !requestId.test(id)))
            return { error: 'image' };
        if (!text.trim() && !ids.length) return { error: 'invalid' };
        const selectedModel = model ? this.models.find(entry => entry.id === model) : this.models.find(entry => entry.default);
        if ((model && !selectedModel) || (effort && !selectedModel?.efforts.includes(effort))) return { error: 'model' };
        if (collaboration === 'plan' && !selectedModel) return { error: 'model' };
        if (ids.length && selectedModel?.image === false) return { error: 'image_model' };
        let files;
        try { files = this.attachments.files(ids, session, this.imageDirectory, this.imageGroup); }
        catch { return { error: 'image' }; }
        if (key) {
            this.submissions.set(key, now + 10 * 60 * 1000);
            if (this.submissions.size > 128) this.submissions.delete(this.submissions.keys().next().value);
        }
        const current = this.current = {
            task: randomUUID(),
            session,
            submission,
            thread,
            id: '',
            state: 'running',
            activity: 'thinking',
            files,
            imageDirectory: this.imageDirectory,
            items: [{ role: 'user', text: limitText(text), ...(files.length ? { images: files.length } : {}) }]
        };
        const server = this.server;
        const input = files.map(file => ({ type: 'localImage', path: imageMount + '/' + file }));
        if (text.trim()) input.unshift({ type: 'text', text: text.trim(), text_elements: [] });
        const explicit = refs.map(ref => this.nativeCatalog.references.get(ref));
        const collaborationMode = collaboration && selectedModel ? {
            mode: collaboration, settings: { model: selectedModel.id, reasoning_effort: effort || null, developer_instructions: null }
        } : null;
        this.startTurn(server, current, input, profiles[collaboration === 'plan' ? 'read' : mode],
            model, effort, explicit, collaborationMode).catch(error => {
            if (this.server !== server || this.current !== current || !this.active()) return;
            this.finish(current, 'failed', error.message === 'catalog' ? 'catalog' : 'turn');
            // The server may have accepted a request whose reply timed out. Close it
            // so another send cannot overlap that turn.
            if (error.message === 'timeout') server.close();
        });
        return {};
    }

    async loadThread(server, id, options) {
        if (this.loaded === id) return;
        await server.request('thread/resume', { ...options, threadId: id, excludeTurns: true });
        if (this.server === server) this.loaded = id;
    }

    async startTurn(server, current, input, permissions, model, effort, references, collaborationMode) {
        const options = { cwd: this.cwd, approvalPolicy: 'never', permissions };
        const names = new Set([...((input.find(item => item.type === 'text')?.text || '')
            .matchAll(/(?:^|[^\p{L}\p{N}_$-])\$([\p{L}\p{N}_-]+(?::[\p{L}\p{N}_-]+)?)/gu))].map(match => match[1]));
        const explicit = new Map();
        for (const ref of references) explicit.set(ref.type === 'skill' ? ref.name : appSlug(ref.name), ref);
        const implicit = [...names].filter(name => !explicit.has(name));
        if (implicit.length && !this.nativeCatalog.skills) await this.catalog('skills');
        if (!this.nativeCatalog.apps && implicit.some(name => !this.nativeCatalog.skills?.some(skill => skill.name === name)))
            await this.catalog('apps');
        for (const name of names) {
            if (explicit.has(name)) {
                input.push(explicit.get(name));
                continue;
            }
            const skill = this.nativeCatalog.skills?.find(skill => skill.name === name);
            const app = this.nativeCatalog.apps?.find(app => appSlug(app.name) === name);
            if (skill) input.push({ type: 'skill', name, path: skill.path });
            else if (app) input.push({ type: 'mention', name: app.name, path: 'app://' + app.id });
        }
        if (this.server !== server || this.current !== current) return;
        if (current.state === 'stopping') return this.finish(current, 'interrupted');
        if (model) options.model = model;
        if (!current.thread) {
            const result = await server.request('thread/start', options);
            current.thread = result.thread.id;
            this.loaded = current.thread;
        } else if (this.loaded !== current.thread) await this.loadThread(server, current.thread, options);
        if (this.server !== server || this.current !== current) return;
        if (current.state === 'stopping') {
            this.finish(current, 'interrupted');
            return;
        }
        const result = await server.request('turn/start', {
            ...options, threadId: current.thread, input, summary: 'auto',
            ...(effort ? { effort } : {}), ...(collaborationMode ? { collaborationMode } : {})
        });
        if (!current.id) current.id = result.turn.id;
        if (current.state === 'stopping') this.interrupt(current);
    }

    stop(thread, task) {
        if (!this.active()) return {};
        if (task ? this.current.task !== task : this.current.thread !== thread) return { error: 'stop' };
        if (this.current.state !== 'stopping') {
            this.current.error = undefined;
            this.current.state = 'stopping';
            if (this.current.id) this.interrupt(this.current);
        }
        return {};
    }

    requestUserInput(server, id, data) {
        const current = this.current;
        if (this.server !== server || this.auth.state !== 'connected' || current?.state !== 'running' ||
            !current.id || data?.threadId !== current.thread || data.turnId !== current.id)
            return server.rejectServerRequest(id);
        const requests = current.inputRequests ??= new Map();
        if (requests.has(id)) return;
        const questions = inputQuestions(data.questions);
        if (!questions || requests.size >= 4) return server.rejectServerRequest(id);
        requests.set(id, { token: randomUUID(), questions });
    }

    submitUserInput(task, token, values) {
        const current = this.current;
        if (this.auth.state !== 'connected' || current?.state !== 'running' || current.task !== task || !this.server || this.server.closed)
            return { error: 'answer_expired' };
        const requests = current.inputRequests;
        const pending = requests && [...requests].find(([, item]) => item.token === token);
        if (!pending) return { error: 'answer_expired' };
        const [id, request] = pending;
        let entries;
        try { entries = JSON.parse(values); } catch { return { error: 'answer_invalid' }; }
        if (!Array.isArray(entries) || entries.length !== request.questions.length) return { error: 'answer_invalid' };
        const answers = Object.create(null);
        for (const [index, question] of request.questions.entries()) {
            const selection = entries[index];
            let value;
            if (Number.isInteger(selection?.option)) value = question.options[selection.option]?.value;
            else if (question.other && typeof selection?.text === 'string' && Buffer.byteLength(selection.text) <= 4096)
                value = question.secret ? selection.text : selection.text.trim();
            if (!value) return { error: 'answer_invalid' };
            answers[question.id] = { answers: [value] };
        }
        this.server.write({ id, result: { answers } });
        requests.delete(id);
        return {};
    }

    interrupt(current) {
        const server = this.server;
        if (current.interrupting) return;
        current.interrupting = true;
        server.request('turn/interrupt', { threadId: current.thread, turnId: current.id }).catch(() => {
            current.interrupting = false;
            if (this.server === server && this.current === current && this.active()) {
                current.state = 'running';
                current.error = 'stop';
            }
        });
    }

    finish(current, state, error) {
        this.releaseImages(current);
        current.inputRequests?.clear();
        current.state = state;
        current.error = error;
        current.activity = '';
        if (current.thread && current.id) {
            const history = this.history.get(current.thread) || { loading: false, turns: [] };
            const turn = { id: current.id, state, items: current.items, trace: current.trace, pending: true };
            history.turns = history.turns.filter(item => item.id !== turn.id).concat(turn).slice(-8);
            history.retryAt = 0;
            this.cacheHistory(current.thread, history);
        }
        this.listThreads();
    }

    releaseImages(current) {
        if (!current?.files?.length) return;
        removeImages(current.imageDirectory, current.files);
        current.files = [];
    }

    answer(current, id) {
        let item = current.items.find(entry => entry.id === id);
        if (!item) {
            item = { id, role: 'agent', text: '' };
            current.items.push(item);
            if (current.items.length > 4) current.items.splice(1, 1);
        }
        return item;
    }

    notify(method, data) {
        if (method === 'thread/deleted' || method === 'thread/archived') {
            this.forgetThread(data.threadId);
            this.listThreads();
        }
        if (method === 'skills/changed') this.clearCatalog();
        if (method === 'account/login/completed' && data.loginId === this.loginId) {
            this.loginId = null;
            if (this.auth.state === 'cancelling' && !data.success) return;
            this.auth = data.success ? { state: 'connected' } : { state: 'signed_out', error: 'login' };
            if (data.success) {
                this.installedPlugins(this.server, this.cwd);
                this.listThreads();
            }
        } else if (method === 'account/updated' && data.authMode === null && this.auth.state === 'connected') {
            this.auth = { state: 'signed_out' };
            this.clearModels();
            this.clearCatalog();
            this.attachments.staged.clear();
            this.submissions.clear();
        }

        const current = this.current;
        if (!current || !this.active() || data?.threadId !== current.thread) return;
        if (method === 'serverRequest/resolved') {
            current.inputRequests?.delete(data.requestId);
            return;
        }
        const turnId = data.turnId || data.turn?.id;
        if (current.id && turnId !== current.id) return;
        if (method === 'turn/started') {
            current.id = turnId;
            if (current.state === 'stopping') this.interrupt(current);
        } else if (method === 'item/agentMessage/delta') {
            const item = this.answer(current, data.itemId);
            item.text = limitText(item.text + data.delta);
            current.activity = 'responding';
        } else if (method === 'item/reasoning/summaryTextDelta') {
            current.summaries ??= new Map();
            const segments = current.summaries.get(data.itemId) || [];
            if (data.summaryIndex >= 0 && data.summaryIndex < 12) {
                segments[data.summaryIndex] = limitText((segments[data.summaryIndex] || '') + data.delta, 2500);
                current.summaries.set(data.itemId, segments);
                if (current.summaries.size > 12) current.summaries.delete(current.summaries.keys().next().value);
                recordActivity(current, activity({ id: data.itemId, type: 'reasoning', summary: segments }));
            }
        } else if (method === 'item/started' || method === 'item/completed') {
            const item = data.item;
            if (item.type !== 'contextCompaction' || method === 'item/completed') recordActivity(current, activity(item));
            if (method === 'item/completed') {
                if (item.type === 'agentMessage') this.answer(current, item.id).text = limitText(item.text);
                if (item.type === 'exitedReviewMode' && item.review && !current.items.some(entry => entry.text === item.review))
                    this.answer(current, item.id).text = limitText(item.review);
                if (item.type === 'reasoning') current.summaries?.delete(item.id);
            } else if (item.type === 'commandExecution') current.activity = 'command';
            else if (item.type === 'fileChange') current.activity = 'editing';
        } else if (method === 'turn/completed') {
            current.id = turnId;
            if (current.activity === 'compact' && data.turn.status === 'completed' && !current.trace?.some(item => item.kind === 'compaction'))
                recordActivity(current, activity({ id: turnId, type: 'contextCompaction' }));
            this.finish(current, data.turn.status, data.turn.status === 'failed' ? 'turn' : undefined);
        }
    }

    dispatch(method, params) {
        try {
            this.refresh(method === 'setup');
            if (method === 'workspace') return this.snapshot(params.thread, params.session);
            if (method === 'setup') return this.setup(params.volume);
            if (this.serverState !== 'ready') return { error: 'server' };
            switch (method) {
                case 'login': return this.authorize();
                case 'cancel_login': return this.cancelLogin();
                case 'logout': return this.logout();
                case 'send': return this.send(params);
                case 'change_project': return this.changeProject(params.path);
                case 'catalog': return this.catalog(params.kind);
                case 'plugin_action': return this.pluginAction(params.command, params.key, params.expected);
                case 'thread_action': return this.threadAction(params.command, params.thread, params.value, params.expected);
                case 'upload': return this.auth.state === 'connected' ? this.attachments.upload(params) : { error: 'signed_out' };
                case 'stop': return this.stop(params.thread, params.task);
                case 'answer': return this.submitUserInput(params.task, params.token, params.answers);
                default: return { error: 'invalid' };
            }
        } catch {
            return { error: 'service' };
        }
    }

    close() {
        this.closing = true;
        const server = this.server;
        this.server = null;
        server?.close();
        if (this.installChild?.pid) {
            try { process.kill(-this.installChild.pid, 'SIGTERM'); } catch (error) {
                if (error.code !== 'ESRCH') throw error;
            }
        }
    }
}

function listen(socketPath, workspace) {
    const server = net.createServer({ allowHalfOpen: true }, socket => {
        let input = '';
        socket.setTimeout(3000, () => socket.destroy());
        socket.on('error', () => socket.destroy());
        socket.setEncoding('utf8').on('data', chunk => {
            input += chunk;
            if (input.length > 32768) socket.destroy();
        });
        socket.on('end', async () => {
            let result = { error: 'invalid' };
            try {
                const request = JSON.parse(input);
                socket.setTimeout(27000);
                result = await workspace.dispatch(request.method, request.params);
            } catch {}
            socket.end(JSON.stringify(result));
        });
    });
    server.listen(socketPath);
    return server;
}

if (require.main === module) {
    process.umask(0o077);
    const dir = '/var/run/codex-istore';
    privateDir(dir, { uid: 0, gid: 0 });
    const socketPath = path.join(dir, 'service.sock');
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    const service = new Workspace();
    const server = listen(socketPath, service);
    process.on('SIGTERM', () => {
        service.close();
        server.close();
    });
}

module.exports = { Workspace, listen, provision };
