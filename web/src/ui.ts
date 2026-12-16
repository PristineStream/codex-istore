declare const TRANSLATIONS: Record<string, string>;
const language = document.documentElement?.lang || 'en';
export function _(key: string): string {
	return language.startsWith('zh') && Object.hasOwn(TRANSLATIONS, key) ? TRANSLATIONS[key] : key;
}

// All dynamic content is a node or text, including file names, model output and API errors.
function append(parent: Node, children: unknown) {
	if (Array.isArray(children)) children.forEach(child => append(parent, child));
	else if (children instanceof Node) parent.appendChild(children);
	else if (children != null) parent.appendChild(document.createTextNode(String(children)));
}
export function E<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, any> = {}, children?: unknown): HTMLElementTagNameMap[K] {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs || {})) {
		if (typeof value === 'function') el.addEventListener(key, value);
		else if (value != null) el.setAttribute(key, String(value));
	}
	append(el, children);
	return el;
}
export const dom = {
	content(el: Element, children: unknown) {
		el.replaceChildren();
		append(el, children);
	},
	append
};
