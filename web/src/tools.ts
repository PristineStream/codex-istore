import { E, _ } from './ui';
import type { WorkspaceView } from './types';
import type { Terminal } from '@xterm/xterm';
import { extension } from './api';
import { openRemote } from './remote';

type Action = () => void | Promise<void>;
type Child = Node | string | boolean | number | undefined;
type FolderEntry = { name: string; directory: boolean };
type GitChange = { path: string; status: string };
type GitStatus = { revision: string; branch: string; changes: GitChange[]; truncated: boolean };
type GitOperation = 'stage' | 'unstage' | 'commit' | 'create_branch' | 'switch_branch';
type Preview = { text: string; truncated: boolean };
type FilePreview = Preview & { editable: boolean; revision: string };
type PtyReply = { cursor: number; data: string; truncated: boolean; exitCode: number | null };
type DiffTarget = { kind: 'untracked' | 'unstaged' | 'staged' | 'commit' | 'branch'; branch?: string; path?: string; hash?: string };
type Result = {
	list: { files: FolderEntry[]; truncated: boolean };
	search: { files: string[]; truncated: boolean };
	read: FilePreview;
	status: GitStatus;
	refs: { branches: string[]; commits: { hash: string; title: string }[] };
	diff: Preview;
	pty_open: { id: string; cursor: number };
	pty_read: PtyReply;
	pty_write: { ok: true };
	pty_resize: { ok: true };
} & Record<GitOperation | 'init' | 'save', { ok: true }>;

const toolTitles = { files: _('Files'), git: _('Changes'), terminal: _('Terminal') };
const toolErrors = {
	busy: _('Wait for the current operation to finish.'),
	writer_busy: _('Another task or terminal can edit this project. Use read-only mode or finish that work first.'),
	pty_closed: _('Terminal session ended. Start a new terminal to continue.'),
	signed_out: _('Sign in again to use project tools.'),
	project_changed: _('The working directory changed. Check the path before retrying.'),
	access_changed: _('Access changed. Reopen project tools before continuing.'),
	project_readonly: _('Enable workspace edits to make changes.'),
	invalid: _('Check the name, path or content and try again.'),
	binary: _('Preview is only available for UTF-8 text files.'),
	file_access: _('Cannot open this path. Check permissions and avoid symbolic links.'),
	conflict: _('The file or Git index has changed. Reload before saving.'),
	review_project: _('This project is not an accessible Git repository.'),
	git_config: _('Git tools require a local repository without external filters, included config files or linked worktrees.'),
	git_write: _('Git could not apply this change. Check the branch, permissions and working tree.'),
	tools_timeout: _('The command timed out. Refresh to check the current state.')
};

function group(style: string, ...children: Child[]) {
	return E('div', { 'class': 'cx-tool-' + style }, children.filter(Boolean) as (Node | string)[]);
}

function note(text: string) {
	return E('p', { 'class': 'cx-tool-note' }, [text]);
}

function field(label: string, type = 'text') {
	return E('input', { type, 'aria-label': label, placeholder: label, spellcheck: 'false', autocomplete: 'off' });
}

function download(filename: string, text: string) {
	const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
	const link = E('a', { href: url, download: filename });
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function showBranch(view: WorkspaceView, status: { branch: string; changes: unknown[]; truncated?: boolean }) {
	const badge = view.branchButton;
	if (!badge) return;
	const count = status.changes.length;
	const title = (status.branch || 'Git') + (count ? ' · ' + count + (status.truncated ? '+' : '') : '');
	badge.title = title;
	badge.setAttribute('aria-label', _('Changes') + ' · ' + title);
	badge.querySelector('span').textContent = title;
	badge.hidden = false;
}

class ProjectTools {
	readonly project: string;
	readonly write: boolean;
	readonly notice: HTMLDivElement;
	readonly content: HTMLDivElement;
	readonly tabs: HTMLDivElement;
	readonly container: HTMLFieldSetElement;
	shell?: BrowserTerminal;
	focus?: HTMLElement;
	status?: GitStatus;

	constructor(readonly view: WorkspaceView, kind: string) {
		this.project = view.state.project;
		this.write = view.mode === 'write' && view.state.canWrite !== false;
		this.notice = E('div', { 'class': 'cx-tool-notice', role: 'status' });
		this.content = group('content');
		this.tabs = group('tabs');
		this.container = E('fieldset', { 'class': 'cx-tools' }, [this.tabs, this.notice, this.content]);
		view.showPanel('tools', _('Project tools'), [this.container]);
		if (this.container.isConnected) this.perform(() => this.open(kind));
	}

	call<T extends keyof Result>(command: T, payload: Record<string, string | number> = {}): Promise<Result[T]> {
		if (this.project !== this.view.state.project) throw new Error('project_changed');
		if (this.write !== (this.view.mode === 'write' && this.view.state.canWrite !== false))
			throw new Error('access_changed');
		return this.view.toolsCall(command, payload, this.project) as Promise<Result[T]>;
	}

	async perform(action: Action) {
		if (this.container.disabled) return;
		this.notice.textContent = '';
		this.notice.classList.remove('cx-tool-error');
		try {
			if (this.project !== this.view.state.project) throw new Error('project_changed');
			const result = action();
			if (result && typeof result.then === 'function') {
				this.container.disabled = true;
				this.notice.textContent = _('Working…');
				await result;
				this.notice.textContent = '';
			}
		} catch (error) {
			this.notice.classList.add('cx-tool-error');
			this.notice.textContent = toolErrors[error.message] || _('Could not complete the project operation. Try refreshing.');
		} finally {
			this.container.disabled = false;
			if (this.focus && this.container.isConnected) this.focus.focus();
			this.focus = null;
		}
	}

	button(text: string, action: Action, icon?: string, style = '') {
		return E('button', {
			type: 'button', 'class': 'cx-tool-button ' + style, title: text,
			click: () => this.perform(action)
		}, [icon && this.view.icon(icon), E('span', {}, [text])].filter(Boolean));
	}

	back(action: Action) {
		return this.button(_('Back'), action, 'back', 'cx-tool-icon');
	}

	enter(input: HTMLInputElement, action: Action) {
		input.addEventListener('keydown', event => {
			if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
			event.preventDefault();
			if (!event.repeat) this.perform(action);
		});
	}

	open(kind: string) {
		if (this.view.hasUnsavedFile?.() && !window.confirm(_('Discard unsaved file changes?'))) return;
		this.view.hasUnsavedFile = null;
		this.tabs.replaceChildren(...Object.entries(toolTitles).filter(([id]) => !this.view.hostMode || id !== 'git').map(([id, title]) => {
			const tab = this.button(title, () => this.open(id), id === 'files' ? 'folder' : id);
			tab.setAttribute('aria-pressed', String(id === kind));
			return tab;
		}), note(this.view.hostMode ? _('Full host control') + ' · root' : this.write ? _('Allow workspace edits') : _('Read only')));
		this.content.replaceChildren();
		this.content.hidden = kind === 'terminal';
		if (this.shell) this.shell.pane.hidden = kind !== 'terminal';
		if (kind === 'files') return this.files('');
		if (kind === 'git') return this.git();
		if (!this.shell) this.shell = new BrowserTerminal(this);
		else this.shell.focus();
	}

	async files(path: string, query = '') {
		const data = query ? await this.call('search', { query }) : await this.call('list', { path });
		const reload = () => this.files(path, query);
		const search = field(_('Find files in project'), 'search');
		search.maxLength = 128;
		search.value = query;
		const find = () => this.files(path, search.value.trim());
		this.enter(search, find);
		search.addEventListener('search', () => {
			if (!search.value && query) this.perform(() => this.files(path));
		});
		const items = data.files.map((entry: FolderEntry | string) => {
			const name = typeof entry === 'string' ? entry : entry.name;
			const file = query ? name : [path, name].filter(Boolean).join('/');
			const folder = typeof entry !== 'string' && entry.directory;
			return group('row',
				this.button(name, folder ? () => this.files(file) : () => this.preview(file, reload),
					folder ? 'folder' : 'file', 'cx-tool-main'),
				!folder && this.button(_('Add to chat'), () => this.view.insertFile(file), 'plus', 'cx-tool-icon'));
		});
		this.content.replaceChildren(
			group('bar', search, this.button(_('Search'), find, 'search'),
				this.write && this.button(_('New file'), () => this.editor('', null, reload, path), 'plus')),
			group('bar',
				(path || query) && this.back(() => this.files(query ? path : path.split('/').slice(0, -1).join('/'))),
				group('path', query ? _('Search results') : path || this.project),
				this.button(_('Refresh'), reload, 'refresh', 'cx-tool-icon')),
			group('list', ...items, !items.length && note(query ? _('No matching files') : _('Empty directory')),
				data.truncated && note(_('Showing a partial list. Narrow your search.'))));
	}

	async preview(path: string, back: Action) {
		const data = await this.call('read', { path });
		const controls = group('bar', this.back(back), group('path', path),
			this.button(_('Add to chat'), () => this.view.insertFile(path), 'plus'),
			!data.truncated && this.button(_('Download'), () => download(path.split('/').pop(), data.text), 'download', 'cx-tool-icon'),
			data.editable && this.write && this.button(_('Edit'), () => this.editor(path, data, back), 'edit'));
		const lines = data.text.split('\n').map((_, index) => index + 1).join('\n');
		const source = group('source', E('pre', { 'aria-hidden': 'true' }, [lines]), E('pre', {}, [data.text]));
		source.tabIndex = 0;
		this.content.replaceChildren(controls, source);
		if (data.truncated) this.content.append(note(_('Preview truncated.')));
		else if (!data.editable) this.content.append(note(_('Files larger than 12 KiB open in preview mode.')));
	}

	editor(path: string, data: FilePreview | null, back: Action, directory?: string) {
		const name = field(_('File name'));
		const input = E('textarea', { 'aria-label': _('File content'), spellcheck: 'false', rows: 12, wrap: 'off' });
		input.value = data ? data.text : '';
		const original = input.value;
		const dirty = () => input.isConnected && (input.value !== original || !!name.value);
		this.view.hasUnsavedFile = dirty;
		const leave = () => {
			if (dirty() && !window.confirm(_('Discard unsaved file changes?'))) return;
			this.view.hasUnsavedFile = null;
			return back();
		};
		const save = async () => {
			if (!path && (!name.value.trim() || name.value.includes('/'))) throw new Error('invalid');
			const target = path || [directory, name.value].filter(Boolean).join('/');
			const text = data && data.text.includes('\r\n') ? input.value.replace(/\n/g, '\r\n') : input.value;
			const payload = { path: target, revision: data ? data.revision : '', text };
			if (new TextEncoder().encode(text).length > 12288 || JSON.stringify(JSON.stringify(payload)).length > 29500)
				throw new Error('invalid');
			await this.call('save', payload);
			if (this.view.hasUnsavedFile === dirty) this.view.hasUnsavedFile = null;
			await this.preview(target, back);
		};
		input.addEventListener('keydown', event => {
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
				event.preventDefault();
				if (!event.repeat) this.perform(save);
			}
		});
		this.content.replaceChildren(group('bar', this.back(leave), path ? group('path', path) : name,
			this.button(_('Save'), save, 'check', 'cx-tool-strong')), input, note(_('UTF-8 · 12 KiB maximum')));
		this.focus = path ? input : name;
	}

	async git() {
		let status: GitStatus;
		try {
			status = await this.call('status');
		} catch (error) {
			if (error.message !== 'review_project') throw error;
			this.content.replaceChildren(group('bar', note(toolErrors.review_project),
				this.write && this.button(_('Initialize Git repository'), async () => {
					await this.call('init');
					await this.git();
				}, 'git')));
			return;
		}
		this.status = status;
		if (this.project === this.view.state.project) showBranch(this.view, status);
		const staged: GitChange[] = [], unstaged: GitChange[] = [];
		for (const change of status.changes) {
			if (change.status[0] !== ' ' && change.status !== '??') staged.push(change);
			if (change.status[1] !== ' ') unstaged.push(change);
		}
		const rows = (changes: GitChange[], staged: boolean) => changes.map(change => {
			const kind = staged ? 'staged' : change.status === '??' ? 'untracked' : 'unstaged';
			return group('row',
				E('code', { 'class': 'cx-tool-state' }, [change.status[staged ? 0 : 1]]),
				this.button(change.path, () => this.diff({ kind, path: change.path }, change.path), null, 'cx-tool-main'),
				this.write && this.button(staged ? _('Unstage') : _('Stage'),
					() => this.mutate(staged ? 'unstage' : 'stage', { path: change.path }), staged ? 'x' : 'plus'));
		});
		this.content.replaceChildren(
			group('bar', this.button(status.branch, () => this.branches(), 'git', 'cx-tool-main'),
				this.button(_('Remote'), () => openRemote(this.view, () => open(this.view, 'git')), 'git'),
				this.button(_('History'), () => this.commits()),
				this.button(_('Refresh'), () => this.git(), 'refresh', 'cx-tool-icon')),
			group('list',
				staged.length && note(_('Staged') + ' · ' + staged.length), ...rows(staged, true),
				unstaged.length && note(_('Unstaged') + ' · ' + unstaged.length), ...rows(unstaged, false),
				!status.changes.length && !status.truncated && note(_('Working tree clean')),
				status.truncated && note(_('Only some changes are shown.'))));
		if (this.write && staged.length && !status.truncated)
			this.content.append(this.button(_('Commit staged changes'), () => this.commit(staged), 'check', 'cx-tool-strong'));
	}

	async mutate(command: GitOperation, params: Record<string, string>) {
		await this.call(command, { revision: this.status.revision, ...params });
		await this.git();
	}

	commit(staged: GitChange[]) {
		const name = field(_('Author name')), email = field(_('Author email'), 'email'), message = field(_('Commit message'));
		const confirm = () => this.mutate('commit', { name: name.value, email: email.value, message: message.value });
		this.content.replaceChildren(group('bar', this.back(() => this.git()), group('path', this.status.branch)),
			group('list', ...staged.map(change => note(change.path))), group('bar', name, email),
			group('bar', message, this.button(_('Commit locally'), confirm, 'check', 'cx-tool-strong')));
		this.focus = message;
	}

	async branches() {
		const data = await this.call('refs');
		const input = field(_('New branch name'));
		const create = () => this.mutate('create_branch', { branch: input.value.trim() });
		this.content.replaceChildren(group('bar', this.back(() => this.git()), group('path', _('Branches'))),
			group('list', ...data.branches.map(branch => group('row', group('path', branch), branch === this.status.branch
				? note(_('Current branch')) : group('bar',
					this.button(_('Compare'), () => this.diff({ kind: 'branch', branch }, branch, () => this.branches()), 'diff'),
					this.write && this.button(_('Switch'), () => this.mutate('switch_branch', { branch }), 'git'))))));
		if (this.write) this.content.append(group('bar', input, this.button(_('Create and switch'), create, 'plus')));
	}

	async commits() {
		const data = await this.call('refs');
		this.content.replaceChildren(group('bar', this.back(() => this.git()), group('path', _('Recent commits'))),
			group('list', !data.commits.length && note(_('No commits yet')), ...data.commits.map(({ hash, title }) =>
				group('row', this.button(hash.slice(0, 8) + '  ' + title,
					() => this.diff({ kind: 'commit', hash }, title, () => this.commits()), 'git', 'cx-tool-main')))));
	}

	async diff(params: DiffTarget, title: string, back: Action = () => this.git()) {
		const data = await this.call('diff', params);
		const source = group('diff');
		const comment = field(_('Comment on this change'));
		let target = params.path || params.hash || params.branch;
		let line = '', selected: HTMLElement;
		const where = group('path', target);
		const submit = () => {
			if (!comment.value.trim()) throw new Error('invalid');
			this.view.insertComment(target + line + ' — ' + comment.value.trim());
		};
		this.enter(comment, submit);
		let left = 0, right = 0, file = target;
		const lines = data.text.split('\n');
		for (const text of lines.slice(0, 800)) {
			const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
			if (text.startsWith('diff --git ')) left = right = 0;
			if (hunk) { left = Number(hunk[1]); right = Number(hunk[2]); }
			if (!left && !right && (text.startsWith('+++ b/') || text.startsWith('--- a/')))
				file = text.slice(6).replace(/\t$/, '');
			const anchor = file;
			const change = (left || right) && /^[+ -]/.test(text);
			const at = text[0] === '-' ? left : right;
			const style = !change ? 'meta' : text[0] === '+' ? 'add' : text[0] === '-' ? 'remove' : 'context';
			const row = group('line', E('span', {}, [change ? at : '']), E('span', {}, [text]));
			row.classList.add('cx-tool-' + style);
			if (change) {
				if (text[0] !== '+') left++;
				if (text[0] !== '-') right++;
				const select = this.button(_('Comment on line') + ' ' + at, () => {
					if (selected) selected.classList.remove('cx-tool-selected');
					selected = row;
					row.classList.add('cx-tool-selected');
					target = anchor;
					line = ':' + at;
					where.textContent = target + line;
					comment.focus();
				}, 'plus', 'cx-tool-icon');
				row.prepend(select);
			}
			source.append(row);
		}
		this.content.replaceChildren(group('bar', this.back(back), group('path', title),
			data.text && !data.truncated && this.button(_('Download patch'), () => download('changes.patch', data.text), 'download')),
			data.text ? source : note(_('No differences')));
		if (data.truncated || lines.length > 800) this.content.append(note(_('Preview truncated.')));
		if (data.text) this.content.append(where, group('bar', comment, this.button(_('Add to chat'), submit, 'plus')));
	}
}

// One interactive terminal lives for the lifetime of a tools panel, even
// while its owner switches to Files or Changes. Removing the panel closes it.
class BrowserTerminal {
	readonly pane = group('pty');
	private readonly screen = group('screen');
	private readonly status = note(_('Opening terminal…'));
	private readonly mode: 'read' | 'write';
	private readonly toggle: HTMLButtonElement;
	private readonly observer: MutationObserver;
	private terminal?: Terminal;
	private resize?: ResizeObserver;
	private id = '';
	private disposed = false;
	private ended = false;
	private cursor = 0;
	private pending = new Uint8Array(0);
	private sending = false;
	private timer = 0;
	private resizing = 0;
	private readonly unload = () => this.dispose();

	constructor(private readonly panel: ProjectTools) {
		this.mode = panel.write ? 'write' : 'read';
		this.toggle = panel.button(_('Stop terminal'), () => this.stopOrRestart(), 'stop');
		this.toggle.disabled = true;
		const key = (label: string, value: string) => panel.button(label, () => {
			this.input(new TextEncoder().encode(value));
			this.focus();
		});
		this.status.setAttribute('role', 'status');
		this.screen.setAttribute('role', 'region');
		this.screen.setAttribute('aria-label', _('Terminal'));
		// Escape, Tab and Ctrl+… belong to the foreground program. F6 moves
		// focus back to the toolbar without sending a command to the shell.
		this.screen.addEventListener('keydown', event => event.stopPropagation());
		this.pane.append(
			group('bar', group('path', panel.project), this.toggle),
			this.screen,
			group('bar', key('Esc', '\x1b'), key('Tab', '\t'), key('Ctrl+C', '\x03'),
				panel.button(_('Clear output'), () => { this.terminal?.clear(); this.focus(); }, 'trash')),
			this.status
		);
		panel.container.append(this.pane);
		this.observer = new MutationObserver(() => {
			if (!this.pane.isConnected) this.dispose();
		});
		this.observer.observe(panel.view.panel, { childList: true, subtree: false });
		window.addEventListener('pagehide', this.unload);
		this.start().catch(error => this.fail(error));
	}

	private async start() {
		const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
		if (this.disposed || !this.pane.isConnected) return;
		const terminal = this.terminal = new Terminal({
			fontFamily: 'SFMono-Regular, Menlo, Consolas, "Liberation Mono", "DejaVu Sans Mono", "Noto Sans Mono CJK SC", monospace',
			fontSize: 12, lineHeight: 1.2, cursorBlink: true, scrollback: 3000,
			theme: { background: '#171817', foreground: '#ecefee', cursor: '#ffffff', selectionBackground: '#38516c' },
			disableStdin: true, linkHandler: { activate: () => {} }
		});
		const fit = new FitAddon();
		terminal.loadAddon(fit);
		// xterm creates its dynamic style sheets during open. Mark just those
		// sheets with the controller's nonce before attaching them to the DOM.
		const host = group('pty-host');
		terminal.open(host);
		terminal.textarea?.setAttribute('aria-label', _('Terminal'));
		const nonce = document.querySelector<HTMLScriptElement>('script[nonce]')?.nonce;
		if (nonce) for (const style of host.querySelectorAll('style')) style.nonce = nonce;
		this.screen.append(host);
		// Remeasure on the connected host, including DOM-based font metrics.
		terminal.options.fontSize = 14;
		const measure = () => {
			if (!this.screen.clientWidth || this.ended || this.disposed) return;
			const size = fit.proposeDimensions();
			if (size) terminal.resize(Math.min(512, Math.max(2, size.cols)), Math.min(240, Math.max(1, size.rows)));
		};
		measure();
		const dimensions = () => ({ cols: terminal.cols, rows: terminal.rows });
		this.resize = new ResizeObserver(measure);
		this.resize.observe(this.screen);
		terminal.attachCustomKeyEventHandler(event => {
			if (event.key === 'F6') {
				event.preventDefault();
				this.toggle.focus();
				return false;
			}
			// Retain native copy for a selection. With no selection Ctrl+C
			// still interrupts the foreground job.
			if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c' && terminal.hasSelection())
				return false;
			return true;
		});
		terminal.onData(text => this.input(new TextEncoder().encode(text)));
		terminal.onBinary(bytes => this.input(Uint8Array.from(bytes, ch => ch.charCodeAt(0))));
		const size = dimensions();
		const { id, cursor } = await this.panel.call('pty_open', size);
		if (!id) throw new Error('pty_closed');
		this.id = id;
		if (this.disposed || this.ended || !this.pane.isConnected) return this.close();
		this.cursor = cursor;
		this.toggle.disabled = false;
		const resize = () => {
			clearTimeout(this.resizing);
			this.resizing = window.setTimeout(() => {
				if (!this.id) return;
				this.panel.call('pty_resize', { id, ...dimensions() }).catch(error => this.fail(error));
			}, 100);
		};
		terminal.onResize(resize);
		if (size.cols !== terminal.cols || size.rows !== terminal.rows) resize();
		terminal.options.disableStdin = false;
		this.status.textContent = this.panel.view.hostMode
			? _('Local root shell · F6 for toolbar') : _('Sandboxed shell · Network off · F6 for toolbar');
		this.focus();
		await this.read();
	}

	focus() {
		if (this.pane.isConnected && !this.pane.hidden && !this.ended) this.terminal?.focus();
	}

	private input(data: Uint8Array) {
		if (!this.id || this.disposed || this.ended) return;
		if (this.pending.length + data.length > 128 * 1024) {
			this.status.textContent = _('Input too long. Paste smaller chunks.');
			return;
		}
		const next = new Uint8Array(this.pending.length + data.length);
		next.set(this.pending);
		next.set(data, this.pending.length);
		this.pending = next;
		if (!this.sending && !this.timer) this.timer = window.setTimeout(() => this.flush(), 8);
	}

	private async flush() {
		this.timer = 0;
		this.sending = true;
		try {
			while (this.pending.length && this.id) {
				const data = btoa(String.fromCharCode(...this.pending.subarray(0, 8192)));
				this.pending = this.pending.slice(8192);
				// Never replay input after a timeout. A command may have already run.
				await this.panel.call('pty_write', { id: this.id, data });
			}
		} catch (error) { this.fail(error); }
		finally { this.sending = false; }
	}

	private async read() {
		let failures = 0;
		while (this.id && !this.ended && !this.disposed) {
			if (!this.pane.isConnected) return this.dispose();
			let reply: PtyReply;
			try {
				reply = await this.panel.call('pty_read', { id: this.id, cursor: this.cursor });
				failures = 0;
			} catch (error) {
				if (!['service', 'busy'].includes(error.message) || ++failures > 3) throw error;
				await new Promise(resolve => setTimeout(resolve, 300 * failures));
				continue;
			}
			if (this.ended || this.disposed) return;
			if (reply.truncated) this.terminal.writeln('\r\n' + _('Some terminal output was skipped.'));
			if (reply.data) {
				const bytes = Uint8Array.from(atob(reply.data), c => c.charCodeAt(0));
				await new Promise<void>(resolve => this.terminal.write(bytes, resolve));
			}
			this.cursor = reply.cursor;
			if (reply.exitCode != null) return this.finish(_('Exit code') + ' ' + reply.exitCode);
		}
	}

	private close() {
		if (!this.id) {
			this.toggle.disabled = false;
			return;
		}
		const id = this.id;
		this.id = '';
		this.toggle.disabled = true;
		// Access or project selection can change before the panel unmounts.
		// Use the original binding for this one final best-effort close.
		extension('project_tools', 'pty_close', { id }, this.panel.project, this.mode)
			.catch(() => {}).finally(() => { this.toggle.disabled = false; });
	}

	private finish(message: string) {
		if (this.disposed || this.ended) return;
		this.ended = true;
		clearTimeout(this.timer);
		clearTimeout(this.resizing);
		this.pending = new Uint8Array(0);
		this.close();
		this.resize?.disconnect();
		if (this.terminal) this.terminal.options.disableStdin = true;
		this.status.textContent = message;
		this.toggle.title = _('New terminal');
		this.toggle.replaceChildren(this.panel.view.icon('play'), E('span', {}, [this.toggle.title]));
	}

	private fail(error: Error) {
		this.finish(toolErrors[error.message] || toolErrors.pty_closed);
	}

	private stopOrRestart() {
		if (!this.ended) return this.finish(_('Terminal stopped.'));
		this.dispose();
		this.pane.remove();
		this.panel.shell = new BrowserTerminal(this.panel);
	}

	private dispose() {
		if (this.disposed) return;
		this.finish('');
		this.disposed = true;
		this.observer.disconnect();
		window.removeEventListener('pagehide', this.unload);
		this.terminal?.dispose();
	}
}

export function open(view: WorkspaceView, kind: string) {
	return new ProjectTools(view, kind);
}
