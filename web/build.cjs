const esbuild = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const app = path.resolve(__dirname, '../luci-app-codex-istore');
const outdir = path.join(app, 'htdocs/codex-istore');
const po = fs.readFileSync(path.join(app, 'po/zh_Hans/codex-istore.po'), 'utf8');
const translations = Object.fromEntries([...po.matchAll(/^msgid (".+")\nmsgstr (".+")$/gm)]
    .map(m => [JSON.parse(m[1]), JSON.parse(m[2])]));
esbuild.buildSync({
    entryPoints: [path.join(__dirname, 'src/main.ts')], bundle: true, minify: true, target: 'es2021',
    outdir, define: { TRANSLATIONS: JSON.stringify(translations) }
});
fs.copyFileSync(path.join(__dirname, 'src/launcher.html'), path.join(app, 'root/usr/share/codex-istore/index.html'));
for (const pkg of ['xterm','addon-fit']) {
    fs.copyFileSync(path.join(__dirname,'node_modules/@xterm',pkg,'LICENSE'),
        path.join(app,'root/usr/share/codex-istore','LICENSE-'+pkg));
}
