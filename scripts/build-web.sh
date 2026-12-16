#!/bin/sh
# Build standalone assets before packaging the LuCI directory with either SDK.
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$base/web"
npm ci --no-audit --no-fund
npm run build
cd "$base/crates/gateway"
target=x86_64-unknown-linux-musl
cargo build --release --locked --target "$target"
cp "${CARGO_TARGET_DIR:-target}/$target/release/codex-istore-web" "$base/luci-app-codex-istore/root/usr/share/codex-istore/"
