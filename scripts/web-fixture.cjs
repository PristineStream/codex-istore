'use strict';
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('../web/node_modules/esbuild');

const modules = new Map();
module.exports = function loadWeb(name, globals) {
    if (!modules.has(name)) modules.set(name, esbuild.buildSync({
        entryPoints: [path.join(__dirname, '../web/src', name + '.ts')],
        bundle: true, outfile:'test.js', write: false, format: 'cjs', target: 'es2021',
        define: { TRANSLATIONS: '{}' }
    }).outputFiles[0].text);
    const module = { exports: {} };
    vm.runInNewContext(modules.get(name), {
        module, self: {}, navigator: {}, document: { querySelector() {} }, window: { setTimeout, clearTimeout }, AbortController,
        URL, TextEncoder, ...globals
    });
    return module.exports;
};
