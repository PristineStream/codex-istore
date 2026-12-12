'use strict';
'require baseclass';
'require codex-istore.markdown-it as parser';

var md = parser.create({ html: false, linkify: false });
var tags = new Set([
	'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li',
	'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'em', 'strong', 's', 'hr', 'br'
]);

function appendText(parent, text) {
	parent.appendChild(document.createTextNode(text));
}

function link(url) {
	// Only explicit web destinations become clickable in the router interface.
	if (!/^https?:\/\//i.test(url)) return document.createElement('span');
	try {
		var parsed = new URL(url);
		if (parsed.username || parsed.password) return document.createElement('span');
		var element = document.createElement('a');
		element.setAttribute('href', parsed.href);
		element.setAttribute('target', '_blank');
		element.setAttribute('rel', 'noopener noreferrer');
		return element;
	} catch (error) {
		return document.createElement('span');
	}
}

function renderTokens(tokens, root) {
	var parents = [root];
	for (var token of tokens) {
		if (token.hidden) continue;
		var parent = parents[parents.length - 1];
		if (token.type === 'inline') {
			renderTokens(token.children, parent);
		} else if (token.type === 'text' || token.type === 'softbreak') {
			appendText(parent, token.type === 'softbreak' ? '\n' : token.content);
		} else if (token.type === 'code_inline') {
			appendText(parent.appendChild(document.createElement('code')), token.content);
		} else if (token.type === 'fence' || token.type === 'code_block') {
			var pre = parent.appendChild(document.createElement('pre'));
			pre.setAttribute('tabindex', '0');
			appendText(pre.appendChild(document.createElement('code')), token.content);
		} else if (token.type === 'image') {
			// Display the image label and let the user choose to open the URL.
			var image = parent.appendChild(link(token.attrGet('src')));
			appendText(image, md.renderer.renderInlineAsText(token.children || [], md.options, {}) || _('Image'));
		} else if (tags.has(token.tag)) {
			if (token.nesting === -1) {
				parents.pop();
				continue;
			}
			if (token.tag === 'table') {
				parent = parent.appendChild(document.createElement('div'));
				parent.setAttribute('class', 'cx-markdown-table');
				parent.setAttribute('tabindex', '0');
			}
			var element = token.tag === 'a' ? link(token.attrGet('href')) : document.createElement(token.tag);
			var start = token.tag === 'ol' && token.attrGet('start');
			if (start && /^\d+$/.test(start)) element.setAttribute('start', start);
			var alignment = /^text-align:(left|center|right)$/.exec(token.attrGet('style') || '');
			if (alignment && (token.tag === 'th' || token.tag === 'td')) element.setAttribute('data-align', alignment[1]);
			parent.appendChild(element);
			if (token.nesting === 1) parents.push(element);
		}
	}
}

return baseclass.extend({
	render: function(text) {
		var output = document.createDocumentFragment();
		renderTokens(md.parse(text, {}), output);
		return output;
	}
});
