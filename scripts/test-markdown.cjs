'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const resources = path.join(__dirname, '../luci-app-codex-istore/htdocs/luci-static/resources');
const baseclass = { extend: value => value };
const element = tag => ({
    tag,
    attrs: {},
    children: [],
    appendChild(child) { this.children.push(child); return child; },
    setAttribute(key, value) { this.attrs[key] = String(value); }
});
const document = {
    createElement: element,
    createDocumentFragment: () => element('#fragment'),
    createTextNode: text => ({ text })
};
const all = root => [root, ...(root.children || []).flatMap(all)];
const text = root => root.text ?? root.children.map(text).join('');
const find = (root, tag) => all(root).filter(node => node.tag === tag);

function renderer() {
    const source = file => fs.readFileSync(path.join(resources, 'codex-istore', file), 'utf8');
    const parser = new Function('baseclass', source('markdown-it.js'))(baseclass);
    return new Function('baseclass', 'parser', 'document', '_', source('markdown.js'))(baseclass, parser, document, value => value);
}

test('model Markdown renders headings, inline formatting, nested lists and aligned tables', () => {
    const md = renderer();
    const content = md.render([
        '# 结果', '', '**完成** 和 *建议*，以及 `npm test`。', '',
        '3. 父项', '   - 子项', '', '> 引用', '', '| 名称 | 值 |', '| :--- | ---: |', '| 剩余 | 42 |'
    ].join('\n'));
    assert.equal(text(find(content, 'h1')[0]), '结果');
    assert.equal(text(find(content, 'strong')[0]), '完成');
    assert.equal(text(find(content, 'em')[0]), '建议');
    assert.equal(text(find(content, 'code')[0]), 'npm test');
    assert.equal(find(content, 'ol')[0].attrs.start, '3');
    assert.equal(find(find(content, 'ol')[0], 'ul').length, 1);
    assert.equal(text(find(content, 'blockquote')[0]), '引用');
    assert.equal(find(content, 'th')[1].attrs['data-align'], 'right');
    assert.equal(text(find(content, 'td')[1]), '42');
});

test('unfinished streaming code blocks retain indentation and render cleanly when closed', () => {
    const md = renderer();
    const partial = md.render('~~~js\nif (ready) {\n    run();');
    const full = md.render('~~~js\nif (ready) {\n    run();\n}\n~~~\n\nDone.');
    assert.equal(find(partial, 'pre')[0].attrs.tabindex, '0');
    assert.match(text(find(partial, 'code')[0]), /^if \(ready\) \{\n    run\(\);\n?$/);
    assert.equal(text(find(full, 'p')[0]), 'Done.');
});

test('model Markdown preserves literal HTML and uses explicit, external browser links', () => {
    const md = renderer();
    const content = md.render('<b>literal</b>\n\n[Docs](https://example.com/docs) [local](/admin/status)\n\n![](https://example.com/image.png)');
    assert.ok(text(content).includes('<b>literal</b>'));
    assert.equal(find(content, 'b').length, 0);
    assert.equal(find(content, 'img').length, 0);
    assert.deepEqual(find(content, 'a').map(node => node.attrs.href),
        ['https://example.com/docs', 'https://example.com/image.png']);
    assert.equal(text(find(content, 'a')[1]), 'Image');
    for (const link of find(content, 'a')) {
        assert.equal(link.attrs.target, '_blank');
        assert.equal(link.attrs.rel, 'noopener noreferrer');
    }
});
