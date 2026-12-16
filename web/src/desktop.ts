import { E, dom, _ } from './ui';
import type { WorkspaceView, Thread, Snapshot, Message, Turn } from './types';
import * as tools from './tools';
import * as automations from './automations';

type IconButton = (icon: string, title: string, run: (event?: any) => void, label?: boolean) => HTMLButtonElement;
type Dictionary = Record<string, string>;
const shortcuts = [
	['Ctrl K', _('Command menu')], ['Ctrl Shift O', _('New conversation')],
	['Ctrl B', _('Show history')], ['Ctrl O', _('Open project')], ['Ctrl F', _('Find in chat')],
	['Ctrl Shift E', _('Files')], ['Ctrl Shift G', _('Review changes')], ['Ctrl J', _('Terminal')],
	['Ctrl ,', _('Settings')], ['Ctrl /', _('Keyboard shortcuts')], ['Ctrl 1–9', _('Recent conversations')],
	['Ctrl Alt P', _('Pin conversation')], ['Ctrl Alt R', _('Rename this conversation')],
	['Ctrl Shift A', _('Archive this conversation')], ['↑', _('Restore previous prompt')],
	['Esc', _('Close')], ['Shift Enter', _('New line')]
];
const toolNames = new Set(['files', 'git', 'terminal']);
const pretty = (n: number) => n?.toLocaleString() ?? '—';
const nameOf = (path: string) => path?.split('/').pop() || _('Workspace');
const muted = (text: string) => E('p', {class: 'cx-muted'}, [text]);
const group = (...nodes: Node[]) => E('div', { class: 'cx-command-list' }, nodes);
const line = (name: string, value: string | HTMLElement) =>
	E('div', { class: 'cx-setting' }, [E('span', {}, [name]), typeof value === 'string' ? E('strong', {}, [value]) : value]);

export function create(v: WorkspaceView, icon: IconButton, commands: Dictionary, errors: Dictionary) {
	const ephemeral = new Map<string, unknown>();
	function read(name: string) {
		if (v.hostMode) return ephemeral.get(name);
		try { return JSON.parse(localStorage.getItem('cx.' + name)); } catch { return null; }
	}
	function save(name: string, value: unknown) {
		if (v.hostMode) ephemeral.set(name, value);
		else try { localStorage.setItem('cx.' + name, JSON.stringify(value)); } catch {}
	}
	function list(key: string): string[] {
		const value = read(key);
		return Array.isArray(value) ? value.filter(id => typeof id === 'string') : [];
	}
	let alive = true, route = [v.thread], position = 0, keyIndex = -1;
	let running = new Map<string,string>();
	let timer: number, fileTimer: number, project = '', branchAt = 0, branchPending = false;
	let pinned: string[] = [], unread: string[] = [];
	const olderPins = new Map<string, Thread>();
	const restored = new Set<string>();
	const showError = (e: Error, host = v.feedback) => {
		dom.content(host, E('p', { class: 'cx-notice cx-warning', role: 'alert' }, [errors[e.message] || errors.command]));
	};
	const nav = (name: string, text: string, command: string) => icon(name, text, () => v.runSlash(command), true);
	const act = (name: string, text: string, fn: () => void) => icon(name, text, fn, true);

	function applyTheme() {
		v.root.dataset.theme = ['dark', 'light'].includes(read('theme')) ? read('theme') : 'system';
		v.root.style.setProperty('--cx-font-size', ([14, 15, 16, 18].includes(read('size')) ? read('size') : 15) + 'px');
	}
	function option(name: string, values: string[], labels: string[], pref: string, changed: (value: string) => void) {
		const select = E('select', { 'aria-label': name }, values.map((value, i) => E('option', { value }, [labels[i]])));
		select.value = pref;
		select.onchange = () => changed(select.value);
		return line(name, select);
	}
	function settings() {
		const notify = E('input', { type: 'checkbox', 'aria-label': _('Task notifications') });
		notify.disabled = !('Notification' in window);
		notify.checked = !notify.disabled && Notification.permission === 'granted' && read('notify');
		const hint = muted(notify.disabled ? _('Notifications require HTTPS and browser support.') : '');
		notify.onchange = async () => {
			if (notify.checked) {
				try { notify.checked = (await Notification.requestPermission()) === 'granted'; }
				catch { notify.checked = false; }
				if (!notify.checked) hint.textContent = _('Allow notifications in your browser settings.');
			}
			save('notify', notify.checked);
		};
		const signout = act('back', _('Sign out'), () => {
			if (window.confirm(v.hostMode ? _('Sign out of the separate ChatGPT account and exit host control?') : _('Sign out of ChatGPT on this router?'))) {
				v.closePanel();
				v.action('logout', []);
			}
		});
		signout.disabled = v.anyActive();
		v.showPanel('settings', _('Settings'), [
			line(_('ChatGPT connected'), signout), line(_('Project'), v.state.project),
			option(_('Appearance'), ['system', 'light', 'dark'], [_('System'), _('Light'), _('Dark')],
				v.root.dataset.theme, value => { save('theme', value); applyTheme(); }),
			option(_('Message size'), ['14', '15', '16', '18'], ['14 px', '15 px', '16 px', '18 px'],
				String(read('size') || 15), value => { save('size', Number(value)); applyTheme(); }),
			line(_('Task notifications'), notify), hint,
			group(nav('activity', _('Usage'), 'usage'), nav('command', _('Keyboard shortcuts'), 'shortcuts'),
				nav('archive', _('Archived conversations'), 'archived'), nav('spark', _('Skills'), 'skills'),
				nav('plugin', _('Connected apps'), 'apps'), nav('terminal', _('MCP servers'), 'mcp'),
				nav('code', _('Show workspace status'), 'status')),
			muted(_('Codex workspace') + ' · iStoreOS')
		]);
	}
	function usage() {
		const output = E('div', { class: 'cx-summary' }, [muted(_('Loading from Codex…'))]);
		const tokens = v.state.tokenUsage;
		const rows = tokens ? [
			line(_('Context used'), pretty(tokens.last?.totalTokens) + ' / ' + pretty(tokens.modelContextWindow)),
			line(_('Conversation tokens'), pretty(tokens.total?.totalTokens))
		] : [];
		v.showPanel('usage', _('Usage'), [...rows, output]);
		v.desktopCall('usage').then(({ account, rateLimits, summary }) => {
			const parts: Node[] = [];
			const plan = rateLimits?.planType || account?.planType;
			if (plan) parts.push(line(_('Plan'), plan));
			for (const period of [rateLimits?.primary, rateLimits?.secondary]) {
				if (period?.usedPercent == null) continue;
				const windowMinutes = period.windowDurationMins;
				const name = (windowMinutes && windowMinutes % 60 === 0 ? windowMinutes / 60 + ' h' : (windowMinutes || '') + ' min');
				parts.push(line(name + ' · ' + _('Used'), period.usedPercent + '%'),
					E('progress', { max: '100', value: period.usedPercent, 'aria-label': name }));
				if (period.resetsAt) parts.push(muted(_('Resets') + ' ' + new Date(period.resetsAt * 1000).toLocaleString()));
			}
			if (rateLimits?.credits?.balance) parts.push(line(_('Credits'), String(rateLimits.credits.balance)));
			if (summary) parts.push(line(_('Lifetime tokens'), pretty(summary.lifetimeTokens)),
				line(_('Peak daily tokens'), pretty(summary.peakDailyTokens)), line(_('Current streak (days)'), pretty(summary.currentStreakDays)));
			if (!summary && !rateLimits?.primary) parts.push(muted(_('No usage data returned for this account.')));
			dom.content(output, parts);
		}).catch(e => showError(e, output));
	}
	function search(archived = false) {
		let generation = 0;
		const input = E('input', { type: 'search', maxlength: 200, placeholder: _('Search chats'), 'aria-label': _('Search chats') });
		const results = group();
		const load = async (cursor = '') => {
			const current = ++generation;
			if (!cursor) results.replaceChildren();
			const loading = muted(_('Loading from Codex…'));
			results.append(loading);
			try {
				const data: { threads: Thread[]; cursor: string } = await v.desktopCall('search', { query: input.value, cursor, archived });
				if (!alive || current !== generation || !results.isConnected) return;
				loading.remove();
				for (const t of data.threads) {
					const title = t.title || _('Untitled conversation');
					const row = archived ? E('div', { class: 'cx-setting' }, [E('span', {}, [title]),
						E('div', { class: 'cx-actions' }, [
							act('undo', _('Restore'), () => v.threadCommand('unarchive', t.id)),
							icon('trash', _('Delete'), () => v.threadCommand('delete', t.id, '', title))
						])]) : act('clock', title, () => v.chooseThread(t.id));
					if (t.snippet) row.append(muted(t.snippet));
					results.append(row);
				}
				if (data.cursor) {
					const more = act('down', _('Load more'), () => { more.remove(); load(data.cursor); });
					results.append(more);
				}
				if (!results.childElementCount) results.append(muted(_('No results.')));
			} catch (e) { if (current === generation) showError(e, loading); }
		};
		input.oninput = () => { ++generation; clearTimeout(timer); timer = window.setTimeout(() => load(), 220); };
		v.showPanel('search', archived ? _('Archived conversations') : _('Search chats'), [
			E('div', {class:'cx-panel-input'}, [input, act(archived ? 'search' : 'archive',
				archived ? _('Search chats') : _('Archived conversations'), () => search(!archived))]), results
		]);
		input.focus(); load();
	}
	function palette() {
		const input = E('input', { type: 'search', placeholder: _('Command menu'), 'aria-label': _('Command menu') });
		const results = group();
		const filter = () => {
			const entries = Object.entries(commands).filter(([key, name]) => (key + ' ' + name).toLowerCase().includes(input.value.toLowerCase()));
			dom.content(results, entries.length ? entries.map(([key, name]) => nav('right', name + '   /' + key, key)) : muted(_('No results.')));
		};
		input.oninput = filter;
		input.onkeydown = e => {
			if (!e.isComposing && e.key === 'Enter') { e.preventDefault(); results.querySelector('button')?.click(); }
			if (e.key === 'ArrowDown') results.querySelector('button')?.focus();
		};
		v.showPanel('palette', _('Command menu'), [E('div', {class:'cx-panel-input'}, [input]), results]);
		filter(); input.focus();
	}
	function changeProject(path: string) {
		if (v.anyActive()) { showError(new Error('busy')); return; }
		if (path !== project && v.closePanel() !== false) v.action('change_project', [path]);
	}
	function projectPicker(input: HTMLInputElement) {
		input.placeholder = v.state.volume ? v.state.volume + '/codex-istore-runtime/gui/workspace' : _('Default workspace');
		const pane = E('div', {class: 'cx-folders'});
		input.parentElement.after(pane);
		let version = 0;
		const browse = async (path: string) => {
			const id = ++version;
			const back = path.split('/').slice(0,-1).join('/');
			const toolbar = E('div', {class: 'cx-actions'}, [
				path ? icon('back', _('Back'), () => browse(back === '/mnt' ? '' : back)) : null,
				E('strong', {}, [path || _('Data drives')]),
				act('undo', _('Default workspace'), () => { input.value = ''; input.focus(); })
			]);
			dom.content(pane, [toolbar, muted(_('Loading from Codex…'))]);
			try {
				const result: {folders:string[];truncated:boolean} = await v.desktopCall('folders', {path});
				if (!pane.isConnected || id !== version) return;
				const rows = result.folders.map(dir => act('folder', nameOf(dir), () => {
					if (path) input.value = dir;
					browse(dir);
				}));
				dom.content(pane, [toolbar, group(...rows)]);
				if (!rows.length) pane.append(muted(_('No accessible subfolders.')));
				if (result.truncated) pane.append(muted(_('Some folders are hidden. You can enter a path above.')));
			} catch {
				if (id === version) dom.content(pane, [toolbar, muted(_('Enter a project path above.'))]);
			}
		};
		browse('');
	}
	function time(seconds: number) {
		if (!seconds) return '';
		const age = Math.max(0, Date.now() / 1000 - seconds);
		return age < 60 ? _('Now') : age < 3600 ? Math.floor(age / 60) + 'm' : age < 86400 ?
			Math.floor(age / 3600) + 'h' : Math.floor(age / 86400) + 'd';
	}
	function refreshBranch() {
		if (v.hostMode || branchPending || !project || v.active() || Date.now() < branchAt) return;
		branchPending = true;
		branchAt = Date.now() + 45000;
		const expected = project;
		v.toolsCall('status', {}, expected).then(result => {
			if (!alive || project !== expected) return;
			tools.showBranch(v, result);
		}).catch(() => { if (expected === project) v.branchButton.hidden = true; })
			.finally(() => { branchPending = false; });
	}
	function sidebar(data: Snapshot, selected: Thread) {
		if (project !== data.project) {
			project = data.project;
			running.clear();
			route = [v.thread]; position = 0;
			pinned = list('pinned.' + project);
			olderPins.clear(); restored.clear();
			unread = list('unread.' + project);
			v.branchButton.hidden = true;
			branchAt = 0;
			if (!v.hostMode) showProjects();
		}
		function showProjects() {
			const recent = list('projects').filter(path => path !== project).slice(0, 6);
			save('projects', [project, ...recent]);
			const current = act('folder', nameOf(project), () => v.editProject());
			current.classList.add('cx-current-project');
			current.title = project;
			dom.content(v.recentProjects, [...recent.map(path => {
				const open = act('folder', nameOf(path), () => changeProject(path));
				open.title = path;
				return open;
			}), current]);
			v.workspacePath.textContent = nameOf(project);
			v.projectButton.title = project;
			v.projectButton.setAttribute('aria-label', _('Change directory') + ' · ' + project);
		}
		const active = data.tasks || (data.current && v.active() ? [data.current] : []);
		const ids = new Set(active.map(t => t.thread));
		const next = new Map<string,string>(active.map(t => [t.task, t.thread] as const));
		for (const [task, id] of running) {
			if (next.has(task) || !id) continue;
			branchAt = 0;
			if (v.thread !== id) flag(id, true);
			if (document.hidden && read('notify') && window.Notification?.permission === 'granted')
				try { new Notification('Codex', {body: (data.threads.find(t => t.id === id)?.title || _('Untitled conversation')) + ' · ' + _('Task ended.')}); } catch {}
		}
		running = next;
		refreshBranch();
		v.backButton.disabled = !position;
		v.nextButton.disabled = position === route.length - 1;
		v.threadTitle.textContent = selected?.title || (v.thread ? _('Untitled conversation') : _('New conversation'));
		v.threadMore.hidden = !v.thread;
		v.projectAlert.textContent = data['projectError'] ? _('Could not open the requested directory. Restored the previous workspace.') :
			data['projectFallback'] ? _('Saved directory unavailable. Using the default workspace.') : '';
		const tokens = data.tokenUsage;
		v.contextButton.title = tokens?.last ? _('Context used') + ' · ' + pretty(tokens.last.totalTokens) + ' / ' + pretty(tokens.modelContextWindow) : _('Usage');
		for (const t of data.threads) if (pinned.includes(t.id)) olderPins.set(t.id, t);
		for (const id of pinned.slice(0, 25)) {
			if (olderPins.has(id) || restored.has(id)) continue;
			restored.add(id);
			const expected = project;
			v.desktopCall('open', {id, summary:true}, expected).then(result => {
				if (!alive || !result.summary || expected !== project || !pinned.includes(id)) return;
				olderPins.set(id, result.summary);
				v.paintConversation();
			}).catch(() => {});
		}
		const pins = pinned.map(id => olderPins.get(id)).filter(Boolean);
		const key = JSON.stringify([data.threads, v.thread, pins, unread, active.map(t => [t.task,t.state,t.thread,t.waitingForInput,t.activity]), Math.floor(Date.now()/60000)]);
		if (v.threadKey === key) return;
		v.threadKey = key;
		const focus = document.activeElement?.closest<HTMLElement>('[data-cx-thread]')?.dataset.cxThread;
		v.threadRows.clear();
		const rows = [];
		if (active.length) {
			rows.push(E('li', {class: 'cx-section-title cx-task-count'}, [
				_('Running tasks'), E('span', {}, [active.length + ' / ' + (data.maxTasks || 4)])
			]));
			for (const task of active) {
				const thread = data.threads.find(t => t.id === task.thread);
				if (!thread) continue;
				const row = v.threadRow(thread);
				row.classList.add('cx-running');
				row.classList.toggle('cx-needs-answer', !!task.waitingForInput);
				const label = task.waitingForInput ? _('Waiting for your answer…') :
					task.state === 'stopping' ? _('Stopping the task…') :
					task.activity === 'command' ? _('Running a workspace command…') :
					task.activity === 'responding' ? _('Codex is responding…') :
					task.mode === 'write' ? _('Updating workspace files…') : _('Codex is working…');
				const select = row.querySelector('.cx-thread');
				dom.content(select, [E('span', {}, [thread.title || _('Untitled conversation')]), E('small', {}, [label])]);
				const stop = icon('stop', _('Stop task in %s').replace('%s', () => thread.title || _('Untitled conversation')),
					() => v.action('stop', [task.thread, task.task]));
				stop.disabled = task.state === 'stopping';
				row.querySelector('.cx-icon-btn').replaceWith(stop);
				rows.push(row);
			}
		}
		for (const pin of [true, false]) {
			const threads = (pin ? pins : data.threads.filter(t => !pinned.includes(t.id))).filter(t => !ids.has(t.id));
			if (!threads.length && (pin || active.length)) continue;
			rows.push(E('li', { class: 'cx-section-title' }, [pin ? _('Pinned') : _('Recent conversations')]));
			for (const t of threads) {
				const row = v.threadRow(t);
				row.classList.toggle('cx-unread', unread.includes(t.id));
				rows.push(row);
			}
		}
		if (!data.threads.length && !pins.length) rows.push(E('li', {class:'cx-no-history'}, [_('Your conversations will appear here.')]));
		dom.content(v.threadList, rows);
		if (focus) v.threadRows.get(focus)?.select.focus({preventScroll:true});
	}
	function flag(id: string, mark: boolean) {
		unread = unread.filter(t => t !== id);
		if (mark) unread.unshift(id);
		save('unread.' + project, unread.slice(0, 100));
	}
	function unpin(id: string) {
		pinned = pinned.filter(t => t !== id);
		save('pinned.' + project, pinned);
	}
	function togglePin(id: string) {
		if (pinned.includes(id)) unpin(id);
		else { pinned = [id, ...pinned].slice(0,25); save('pinned.' + project, pinned); }
		v.closePanel(); v.paintConversation();
	}
	function threadMenu(id: string) {
		const op = (name: string, label: string, command: string) => {
			const btn = act(name, label, () => { v.closePanel(); v.threadCommand(command, id); });
			btn.disabled = !!(v.state.tasks?.some(t => t.thread === id) || v.actionPending);
			return btn;
		};
		v.showPanel('thread', v.state.threads.find(t => t.id === id)?.title || olderPins.get(id)?.title || _('Conversation actions'), [group(
			act('pin', pinned.includes(id) ? _('Unpin conversation') : _('Pin conversation'), () => togglePin(id)),
			act('inbox', unread.includes(id) ? _('Mark as read') : _('Mark unread'), () => {
				flag(id, !unread.includes(id)); v.closePanel(); v.paintConversation();
			}),
			op('edit', _('Rename this conversation'), 'rename'), op('git', _('Fork this conversation'), 'fork'),
			op('archive', _('Archive this conversation'), 'archive'), op('trash', _('Delete'), 'delete')
		)]);
	}
	function addContext() {
		if (v.panelMode === 'context') return v.closePanel();
		v.showPanel('context', _('Add context'), [group(
			act('image', _('Add image'), () => { v.closePanel(); v.imagePicker.click(); }),
			nav('file', _('Files'), 'files'), nav('plan', _('Plan mode'), 'plan'),
			nav('spark', _('Skills'), 'skills'), nav('plugin', _('Connected apps'), 'apps'),
			act('command', _('Command menu'), palette)
		)]);
	}
	function fileSuggestions(text: string) {
		clearTimeout(fileTimer);
		keyIndex = -1;
		const match = /(?:^|\s)@([^\s]{0,128})$/.exec(text);
		if (!match) {
			if (v.panelMode === 'files-suggest') v.closePanel();
			return false;
		}
		const box = group(muted(_('Loading from Codex…')));
		v.showPanel('files-suggest', _('Files'), [box]);
		fileTimer = window.setTimeout(async () => {
			try {
				const { files } = await v.toolsCall('search', { query: match[1] });
				if (!box.isConnected) return;
				dom.content(box, files.length ? files.slice(0, 16).map((path: string) =>
					act('file', path, () => v.insertFile(path))) : muted(_('No results.')));
			} catch (e) { showError(e, box); }
		}, 200);
		return true;
	}
	function composerKey(event: KeyboardEvent) {
		if (['commands', 'mention', 'files-suggest'].includes(v.panelMode)) {
			const items = Array.from(v.panel.querySelectorAll<HTMLButtonElement>('.cx-command-list button:enabled'));
			if (items.length && ['ArrowDown','ArrowUp'].includes(event.key)) {
				event.preventDefault();
				keyIndex = (keyIndex + (event.key === 'ArrowDown' ? 1 : keyIndex < 0 ? 0 : -1) + items.length) % items.length;
				items.forEach((el, i) => el.classList.toggle('cx-selected', keyIndex === i));
				items[keyIndex].scrollIntoView({block:'nearest'});
				return true;
			}
			if (items.length && !event.shiftKey && (event.key === 'Tab' || event.key === 'Enter' && items[keyIndex])) {
				event.preventDefault(); items[Math.max(0, keyIndex)].click(); keyIndex = -1;
				return true;
			}
		}
		if (event.key === 'ArrowUp' && !v.prompt.value && desk.lastPrompt) {
			event.preventDefault(); v.insertComment(desk.lastPrompt);
			return true;
		}
		return false;
	}
	function steer() {
		const { current } = v.state;
		const text = v.prompt.value;
		if (v.steerButton.disabled || v.steerButton.hidden || !current?.steerable) return;
		v.action('desktop', ['steer', JSON.stringify({ task: current.task, thread: v.thread, text }), project], () => {
			desk.lastPrompt = text;
			if (text === v.prompt.value) v.prompt.value = v.draft = '';
			v.updateComposer();
		});
	}
	async function earlier(cursor: string, button: HTMLButtonElement) {
		const thread = v.thread;
		button.disabled = true;
		try {
			const page = await v.desktopCall('history', {thread, cursor});
			if (!alive || thread !== v.thread || cursor !== (v.olderCursor ?? v.state.historyCursor)) return;
			const at = v.transcript.scrollHeight - v.transcript.scrollTop;
			v.older = page.turns.concat(v.older);
			v.olderCursor = page.cursor;
			v.paintConversation();
			v.transcript.scrollTop = v.transcript.scrollHeight - at;
		} catch (e) { showError(e); } finally { button.disabled = false; }
	}
	function copyButton(text: string) {
		const btn = icon('copy', _('Copy'), async () => {
			try {
				if (navigator.clipboard) await navigator.clipboard.writeText(text);
				else {
					const input = E('textarea', {class:'cx-sr'});
					v.root.append(input); input.value = text; input.select();
					try { if (!document.execCommand('copy')) throw Error(); }
					finally { input.remove(); btn.focus(); }
				}
				dom.content(btn, v.icon('check'));
				setTimeout(() => dom.content(btn, v.icon('copy')), 1400);
			} catch { showError(Error('command')); }
		});
		return btn;
	}
	function messageTools(item: Message, turn: Turn) {
		const controls = [copyButton(item.text || '')];
		if (item.role === 'user' && item.text) controls.push(icon('edit', _('Reuse prompt'), () => v.insertComment(item.text)));
		if (item.role === 'user' && turn.id && !v.active() && turn.id !== v.state.current?.task) {
			const transform = (command: string) => {
				const thread = v.thread;
				if (command === 'revert' && !window.confirm(_('Remove this turn and all later messages? This cannot be undone. Project files will stay unchanged.'))) return;
				v.action('desktop', [command, JSON.stringify({ thread, turn: turn.id }), project], data => {
					if (data.thread) return v.chooseThread(data.thread);
					if (v.thread !== thread) return;
					v.older = []; v.olderCursor = null;
					v.state.turns = []; v.state.historyState = 'loading';
					v.paintConversation();
					if (!v.draft) v.insertComment(item.text);
				});
			};
			controls.push(icon('git', _('Fork after this turn'), () => transform('fork')),
				icon('undo', _('Revert conversation to before this turn'), () => transform('revert')));
		}
		return E('div', {class: 'cx-message-actions'}, controls);
	}
	function codeBlocks() {
		for (const block of v.transcript.querySelectorAll('pre')) {
			const code = block.firstElementChild;
			if (code?.tagName === 'CODE') block.prepend(copyButton(code.textContent));
		}
	}
	function exportChat() {
		const messages = [...v.transcript.querySelectorAll('article')].map(el =>
			'## ' + el.querySelector('strong').textContent + '\n\n' + el.querySelector<HTMLElement>('.cx-message-text').innerText);
		if (!messages.length) return;
		const url = URL.createObjectURL(new Blob([messages.join('\n\n')], { type: 'text/plain;charset=utf-8' }));
		const a = E('a', { href: url, download: 'codex-' + v.thread + '.txt' });
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	function findInChat() {
		const field = E('input', {type: 'search', 'aria-label': _('Find in chat'), placeholder: _('Find in chat')});
		const results = group();
		field.oninput = () => {
			const q = field.value.toLocaleLowerCase();
			const found = Array.from(v.transcript.querySelectorAll<HTMLElement>('.cx-message-text')).filter(el =>
				q && el.textContent.toLocaleLowerCase().includes(q));
			dom.content(results, found.length ? found.map(el => {
				const start = el.textContent.toLocaleLowerCase().indexOf(q);
				return act('search', el.textContent.slice(Math.max(0,start-30), start+70), () => {
					v.closePanel(); el.scrollIntoView({block:'center'}); el.classList.add('cx-found');
					setTimeout(() => el.classList.remove('cx-found'), 1800);
				});
			}) : muted(_('No results.')));
		};
		v.showPanel('find', _('Find in chat'), [E('div', {class:'cx-panel-input'}, [field]), results]);
		field.focus();
	}
	function run(command: string) {
		if (v.hostMode && !Object.hasOwn(commands, command)) return false;
		if (toolNames.has(command)) {
			tools.open(v, command);
			branchAt = 0;
		} else if (command === 'automations' || command === 'inbox') automations.open(v, command);
		else if (command === 'shortcuts') v.showPanel(command, commands[command], shortcuts
			.filter(([keys]) => !v.hostMode || !['Ctrl O', 'Ctrl Shift G'].includes(keys))
			.map(([keys, value]) => line(value, E('kbd',{},[keys]))));
		else if (command === 'settings') settings();
		else if (command === 'export') exportChat();
		else if (command === 'usage') usage();
		else if (command === 'archived' || command === 'search') search(command === 'archived');
		else return false;
		return true;
	}
	function keys(e: KeyboardEvent) {
		if (e.isComposing || e.defaultPrevented) return;
		if (e.key === 'Escape') {
			if (v.panelMode) v.closePanel();
			else if (v.drawerOpen) v.toggleHistory();
			return;
		}
		if (v.panelMode && (v.panelModal || (v.split && v.panel.contains(e.target as Node)))) {
			if (e.key === 'Tab' && v.panelModal) {
				const focusable = Array.from(v.panel.querySelectorAll<HTMLElement>('button:enabled, input:enabled, textarea:enabled, select:enabled, a[href], [tabindex="0"]')).filter(el => el.getClientRects().length);
				const end = focusable.length - 1;
				if (document.activeElement === focusable[e.shiftKey ? 0 : end]) {
					e.preventDefault(); focusable[e.shiftKey ? end : 0]?.focus();
				}
			}
			return;
		}
		if (!(e.ctrlKey || e.metaKey)) return;
		const k = (e.altKey ? 'a' : '') + (e.shiftKey ? 's' : '') + e.key.toLowerCase();
		const map = {
			k: palette, sp: palette, b: () => v.toggleHistory(), so: () => v.chooseThread(''),
			o: () => v.editProject(), f: findInChat, se: () => run('files'), sg: () => run('git'),
			j: () => run('terminal'), '`': () => run('terminal'), ',': settings, '/': () => run('shortcuts'),
			ap: () => v.thread && togglePin(v.thread), ar: () => v.runSlash('rename'), sa: () => v.runSlash('archive'),
			'[': () => desk.go(-1), ']': () => desk.go(1)
		};
		if (/^[1-9]$/.test(k) && v.state.threads[Number(k)-1]) {
			e.preventDefault(); v.chooseThread(v.state.threads[Number(k)-1].id);
		} else if (Object.hasOwn(map, k)) { e.preventDefault(); if (!e.repeat) map[k](); }
	}
	function beforeUnload(e: BeforeUnloadEvent) {
		if (v.hasUnsavedFile?.()) { e.preventDefault(); e.returnValue = true; }
	}
	function outside(e: MouseEvent) {
		if (v.panelMode && !v.split && !v.panelModal && !v.panel.contains(e.target as Node) && !v.composer.contains(e.target as Node)) v.closePanel();
	}
	const desk = {
		nav, time, sidebar, refreshBranch, projectPicker, threadMenu, addContext, fileSuggestions, composerKey, steer, earlier, usage, palette,
		messageTools, codeBlocks, unpin, run, lastPrompt: '',
		saveModel() { save('model', v.model); save('effort', v.effort); },
		navigate(id: string, browsing: boolean) {
			if (!browsing) {
				route = route.slice(0, position+1).concat(id).slice(-60);
				position = route.length - 1;
			}
			flag(id, false);
		},
		go(step: number) {
			const next = position + step;
			if (next >= 0 && next < route.length && !v.actionPending) {
				position = next; v.chooseThread(route[position], true);
			}
		},
		mount() {
			applyTheme();
			v.model = read('model') || v.model;
			v.effort = read('effort') || v.effort;
			v.branchButton.hidden = true;
			v.workspace.addEventListener('dragover', (event: DragEvent) => {
				if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); v.composer.classList.add('cx-drop'); }
			});
			v.workspace.addEventListener('dragleave', () => v.composer.classList.remove('cx-drop'));
			v.workspace.addEventListener('drop', (event: DragEvent) => {
				event.preventDefault(); v.composer.classList.remove('cx-drop');
				if (!v.fileButton.disabled && !v.panelModal) v.addImages([...event.dataTransfer.files]);
			});
			window.addEventListener('beforeunload', beforeUnload);
			document.addEventListener('keydown', keys);
			document.addEventListener('mousedown', outside);
		},
		dispose() {
			alive = false; clearTimeout(timer); clearTimeout(fileTimer);
			window.removeEventListener('beforeunload', beforeUnload);
			document.removeEventListener('keydown', keys);
			document.removeEventListener('mousedown', outside);
		}
	};
	return desk;
}
