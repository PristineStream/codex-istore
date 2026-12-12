'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { imageMount } = require('./attachments');

const workspace = '/workspace';
const frameLimit = 8 * 1024 * 1024;
const profiles = {
    read: 'istore-read',
    write: 'istore-write'
};

function config(cwd) {
    const key = JSON.stringify(cwd);
    const args = [
        'approval_policy="never"',
        'default_permissions="istore-read"',
        'cli_auth_credentials_store="file"',
        'web_search="disabled"',
        'features.default_mode_request_user_input=true',
        'features.use_legacy_landlock=false',
        `projects.${key}.trust_level="untrusted"`
    ];
    for (const [mode, profile] of Object.entries(profiles)) {
        // Only the workspace, essential tools, and this instance's temporary files
        // are visible to shell commands. In particular, keep Codex auth out of reach.
        const resources = '"/home/codex/skills"="read","/home/codex/.agents/skills"="read","/home/codex/plugins/cache"="read"';
        args.push(
            `permissions.${profile}.filesystem={":root"="deny",":minimal"="read","/opt/codex"="read",${resources},"/tmp"="write",${key}="${mode}"}`,
            `permissions.${profile}.network.enabled=false`
        );
    }
    return args.flatMap(value => ['-c', value]);
}

function sandboxArgs(release, home, project, images, cwd, canWrite) {
    const systemPaths = [
        '/bin', '/lib', '/usr/bin', '/usr/lib', '/etc/passwd',
        '/etc/group', '/etc/resolv.conf', '/etc/hosts', '/etc/ssl/certs'
    ];
    return [
        '--die-with-parent', '--new-session', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        ...systemPaths.flatMap(path => ['--ro-bind', path, path]),
        '--ro-bind', release, '/opt/codex',
        '--bind', home, '/home/codex',
        canWrite ? '--bind' : '--ro-bind', project, cwd,
        ...(images ? ['--ro-bind', images, imageMount] : []),
        '--chdir', cwd,
        '--', '/opt/codex/bin/codex', 'app-server', '--listen', 'stdio://',
        ...config(cwd)
    ];
}

class AppServer extends EventEmitter {
    constructor(release, home, project, identity, images, { cwd = workspace, canWrite = true } = {}) {
        super();
        this.pending = new Map();
        this.sequence = 0;
        this.buffer = '';
        this.cwd = cwd;
        this.canWrite = canWrite;
        // The child never inherits rpcd's environment or the router CLI's credentials.
        this.process = spawn(release + '/codex-resources/bwrap', sandboxArgs(release, home, project, images, cwd, canWrite), {
            ...identity,
            cwd: '/',
            env: {
                PATH: '/opt/codex/codex-path:/opt/codex/codex-resources:/usr/bin:/bin',
                HOME: '/home/codex',
                CODEX_HOME: '/home/codex',
                USER: 'codex-istore',
                SHELL: '/bin/sh',
                SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
                LANG: 'C.UTF-8'
            },
            stdio: ['pipe', 'pipe', 'ignore']
        });
        this.process.stdout.setEncoding('utf8').on('data', chunk => this.receive(chunk));
        this.process.stdin.on('error', () => this.close());
        this.process.once('error', () => this.close());
        this.process.once('exit', () => this.close());
    }

    async initialize() {
        await this.request('initialize', {
            clientInfo: { name: 'codex_istore', title: 'Codex for iStoreOS', version: '0.3.6' },
            capabilities: { experimentalApi: true }
        });
        this.write({ method: 'initialized' });

        const netNamespace = fs.readlinkSync('/proc/self/ns/net');
        const check = 'net=$(readlink /proc/self/ns/net) && test -n "$net" && test "$net" != "$1" && ' +
            'test ! -r /home/codex/auth.json && test ! -r /home/codex/config.toml && test ! -e /etc/config && test -r "$3" && test -x "$3" || exit 1; ' +
            'if probe=$(mktemp "$3/.codex-istore-check.XXXXXX" 2>/dev/null); then ' +
            'rm -f -- "$probe" && test "$2" = write; else test "$2" = read; fi';
        for (const [mode, profile] of Object.entries(profiles)) {
            if (mode === 'write' && !this.canWrite) continue;
            const result = await this.request('command/exec', {
                cwd: this.cwd,
                permissionProfile: profile,
                command: ['/bin/sh', '-c', check, 'codex-istore', netNamespace, mode, this.cwd],
                timeoutMs: 5000
            });
            if (result.exitCode !== 0) throw new Error('sandbox');
        }
    }

    write(message) {
        if (!this.closed) this.process.stdin.write(JSON.stringify(message) + '\n');
    }

    request(method, params, timeoutMs = 25000) {
        if (this.closed) return Promise.reject(new Error('server'));
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error('timeout'));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timeout });
            this.write({ id, method, params });
        });
    }

    receive(chunk) {
        if (this.discardFrame) {
            const end = chunk.indexOf('\n');
            if (end < 0) return;
            chunk = chunk.slice(end + 1);
            this.discardFrame = false;
        }
        this.buffer += chunk;
        for (let end; (end = this.buffer.indexOf('\n')) >= 0;) {
            const line = this.buffer.slice(0, end);
            this.buffer = this.buffer.slice(end + 1);
            if (line.length > frameLimit) {
                this.rejectLargeReply(line);
                continue;
            }
            try {
                this.handle(JSON.parse(line));
            } catch {
                return this.close();
            }
        }
        if (this.buffer.length > frameLimit) {
            this.rejectLargeReply(this.buffer);
            this.buffer = '';
            this.discardFrame = true;
        }
    }

    rejectLargeReply(frame) {
        // Native stdio replies put the numeric request ID before the payload.
        // Drain the rest of this frame without interrupting the current turn.
        const header = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*(\d+)\s*[,}]/.exec(frame.slice(0, 200));
        if (header) this.handle({ id: Number(header[1]), error: { message: 'response_too_large' } });
    }

    handle(message) {
        if (message.method && message.id != null) {
            if (message.method === 'item/tool/requestUserInput' && this.emit('user-input', message.id, message.params)) return;
            this.rejectServerRequest(message.id);
        } else if (message.method) {
            this.emit('notification', message.method, message.params);
        } else if (this.pending.has(message.id)) {
            const { resolve, reject, timeout } = this.pending.get(message.id);
            clearTimeout(timeout);
            this.pending.delete(message.id);
            if (message.error) reject(new Error(message.error.message));
            else resolve(message.result);
        }
    }

    rejectServerRequest(id) {
        // Permission escalation and client-side tool calls are unsupported.
        this.write({ id, error: { code: -32601, message: 'Client request unsupported' } });
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.process.kill();
        for (const { reject, timeout } of this.pending.values()) {
            clearTimeout(timeout);
            reject(new Error('server'));
        }
        this.pending.clear();
        this.emit('closed');
    }
}

module.exports = { AppServer, profiles, workspace };
