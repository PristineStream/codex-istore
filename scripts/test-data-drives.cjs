'use strict';

// Run the installed shell logic with a private mount table and a fake, non-executable
// runtime payload. Only status, volumes and location are used. Never install or run it.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const script = fs.readFileSync(path.resolve(__dirname, '../luci-app-codex-istore/root/usr/bin/codex-istore'), 'utf8');
const supported = process.getuid?.() === 0 && fs.existsSync('/lib/ld-musl-x86_64.so.1') &&
    spawnSync('ucode', ['-e', 'import { lstat } from "fs";']).status === 0;

function device(t, name, withStat) {
    const root = fs.mkdtempSync('/tmp/codex-drive-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const disk = root + '/mnt/' + name;
    const bin = root + '/bin';
    const release = disk + '/codex-istore-runtime/' + script.match(/^VERSION=(.*)$/m)[1] + '-x86_64-unknown-linux-musl';
    fs.mkdirSync(bin);
    for (const cmd of ['awk','sort','cat','uname','ucode', ...(withStat ? ['stat'] : [])]) {
        const source = ['/usr/bin/', '/bin/'].map(dir => dir+cmd).find(f => fs.existsSync(f));
        if (source) fs.symlinkSync(source, bin + '/' + cmd);
    }
    fs.mkdirSync(disk, { recursive: true });
    fs.chmodSync(root + '/mnt', 0o1777);
    const launcher = script.replace(/^PATH=.*$/m, 'PATH=' + bin)
        .replaceAll('/etc/codex-istore-runtime', root + '/config')
        .replaceAll('/proc/mounts', root + '/mounts')
        .replace(/(?<!\\)\/mnt/g, root + '/mnt')
        .replaceAll('\\/mnt', (root + '/mnt').replaceAll('/', '\\/'));
    function mount(options, mode = 0o755) {
        fs.chmodSync(disk, mode);
        fs.writeFileSync(root + '/mounts', 'device ' + disk + ' ext4 ' + options + ' 0 0\n');
    }
    function provision() {
        for (const file of ['bin/codex','bin/codex-code-mode-host','codex-path/rg','codex-resources/bwrap']) {
            fs.mkdirSync(path.dirname(release + '/' + file), { recursive: true });
            fs.writeFileSync(release + '/' + file, '', {mode:0o755});
        }
        fs.writeFileSync(release + '/.verified', script.match(/^SHA512='(.+)'$/m)[1]);
        fs.writeFileSync(root + '/config', disk + '\n');
    }
    function run(action) {
        const result = spawnSync('/bin/sh', ['-s','--',action], {input:launcher, encoding:'utf8', timeout:5000});
        assert.equal(result.status,0,result.stderr);
        return result.stdout.trim();
    }
    return { disk, release, mount, provision, run };
}

test('fresh devices discover their own drive and reuse only their own runtime without coreutils stat', {skip:!supported}, t => {
    for (const name of ['nvme0n1p3','data-02']) {
        const d = device(t,name,false);
        d.mount('rw');
        assert.equal(JSON.parse(d.run('status')).state,'missing');
        assert.equal(d.run('volumes'),d.disk + '\t0');
        d.provision();
        assert.equal(d.run('volumes'),d.disk + '\t1');
        assert.equal(JSON.parse(d.run('status')).state,'installed');
        assert.equal(d.run('location'),d.release);
    }
});

test('runtime lookup and installation agree on readonly, noexec, private and untrusted volumes', {skip:!supported}, t => {
    const d = device(t,'usb-data',true);
    d.provision();
    for (const [opts,mode] of [['ro',0o755],['rw,noexec',0o755],['rw',0o700],['rw',0o777]]) {
        d.mount(opts,mode);
        assert.equal(d.run('volumes'),'');
        assert.equal(JSON.parse(d.run('status')).state,'unavailable',opts + ' ' + mode.toString(8));
    }
    d.mount('rw');
    assert.equal(JSON.parse(d.run('status')).state,'installed');
});
