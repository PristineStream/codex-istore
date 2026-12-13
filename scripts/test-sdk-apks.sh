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
grep -q '^    - libstdcpp6$' "$root/main.info"
for pkg in "$app" "$translation" "$metadata"; do
    apk --allow-untrusted extract --destination "$root" "$pkg"
done

runtime=/usr/share/codex-istore/node/bin/node
test -x "$root$runtime"
"$root$runtime" --version | grep -qx 'v22.24.0'
test -s "$root/usr/share/codex-istore/node/LICENSE"
head -1 "$root/usr/libexec/rpcd/luci.codex-istore" | grep -Fx "#!$runtime"
grep -Fq "procd_set_param command $runtime /usr/share/codex-istore/service.js" "$root/etc/init.d/codex-istore"
"$root$runtime" "$root/usr/libexec/rpcd/luci.codex-istore" list | grep -q '"workspace"'
"$root$runtime" --check "$root/usr/share/codex-istore/service.js"
test -s "$root/usr/lib/lua/luci/i18n/codex-istore.zh-cn.lmo"
test -s "$root/lib/apk/meta/codex-istore.json"
printf 'APK runtime, launchers, translation and iStore metadata: OK\n'
