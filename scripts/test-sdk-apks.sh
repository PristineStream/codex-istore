#!/bin/sh
# Verify the published package artifacts on an x86_64 musl build host.
set -eu

[ "$#" -eq 3 ] || { echo "Usage: $0 <main.apk> <translation.apk> <metadata.apk>" >&2; exit 2; }
app=$1
translation=$2
metadata=$3
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

apk --allow-untrusted verify "$app" "$translation" "$metadata"
apk --allow-untrusted adbdump "$app" > "$root/main.info"
if grep -q '^    - node$' "$root/main.info"; then
    echo 'APK still depends on the unavailable system Node.js package' >&2
    exit 1
fi
grep -q '^  arch: x86_64$' "$root/main.info"
grep -q '^    - script-utils$' "$root/main.info"
for pkg in "$app" "$translation" "$metadata"; do
    apk --allow-untrusted extract --destination "$root" "$pkg"
done

runtime=/usr/share/codex-istore/codex-istore-web
test -x "$root$runtime"
grep -Fq "procd_set_param file $runtime" "$root/etc/init.d/codex-istore"
test ! -e "$root/usr/share/codex-istore/node"
test ! -e "$root/usr/share/codex-istore/service.js"
grep -Fq "exec $runtime --rpc" "$root/usr/libexec/rpcd/luci.codex-istore"
grep -Fq "procd_set_param command $runtime" "$root/etc/init.d/codex-istore"
"$root$runtime" --rpc list | grep -q '"workspace"'
test -s "$root/usr/lib/lua/luci/i18n/codex-istore.zh-cn.lmo"
test -s "$root/lib/apk/meta/codex-istore.json"
printf 'APK runtime, launchers, translation and iStore metadata: OK\n'
test -x "$root/usr/share/codex-istore/codex-istore-web"
test -s "$root/usr/share/codex-istore/index.html"
test -s "$root/usr/share/ucode/luci/controller/codex_istore.uc"
test -s "$root/www/codex-istore/main.css"
test -s "$root/www/codex-istore/main.js"
grep -q 'procd_set_param command /usr/share/codex-istore/codex-istore-web' "$root/etc/init.d/codex-istore"
node - "$root" <<'NODE'
const fs = require('node:fs'), assert = require('node:assert/strict');
const root = process.argv[2];
const read = file => JSON.parse(fs.readFileSync(root + file));
const title = 'Codex工作台';
assert.equal(read('/lib/apk/meta/codex-istore.json').title,title);
assert.equal(read('/usr/share/codex-istore/codex-istore-plugin.json').name,title);
const menu = read('/usr/share/luci/menu.d/luci-app-codex-istore.json');
for (const action of ['api','web'])
    assert.equal(menu['admin/services/codex-istore/' + action].action.function, action);
const acl = read('/usr/share/rpcd/acl.d/luci-app-codex-istore.json')['luci-app-codex-istore'];
assert.ok(!fs.existsSync(root + '/etc/codex-istore-origins'));
assert.ok(fs.existsSync(root + '/usr/share/ucode/codex_istore/origins.uc'));
assert.ok(fs.existsSync(root + '/usr/share/rpcd/ucode/codex-istore'));
const admin = read('/usr/share/rpcd/acl.d/luci-app-codex-istore.json')['luci-app-codex-istore-origins'];
assert.deepEqual(admin.read.ubus['luci.codex-istore.origins'], ['list']);
assert.deepEqual(admin.write.ubus['luci.codex-istore.origins'], ['update']);
assert.ok(!acl.write.ubus['luci.codex-istore.origins']);
assert.deepEqual(acl.read.ubus['luci.codex-istore'], ['status']);
for (const method of ['automation','project_tools','desktop'])
    assert.ok(acl.write.ubus['luci.codex-istore'].includes(method));
NODE
printf 'Standalone workspace, gateway, ACL and store title: OK\n'
