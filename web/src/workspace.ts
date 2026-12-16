import { E, dom, _ } from './ui';
import { invoke, callWorkspace, extension, isAccessError, canOpenHost } from './api';
import * as icons from './icons';
import * as markdown from './markdown';
import * as desktop from './desktop';
import type { WorkspaceView, Turn } from './types';

var imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
var imageLimit = 3 * 1024 * 1024;
var chunkSize = 20 * 1024;
var historyPreferenceKey = 'codex-istore.history-sidebar';
var compactWidth = 740;
var effortLabels = {
	minimal: _('Minimal'), low: _('Low'), medium: _('Medium'), high: _('High'),
	xhigh: _('Extra high'), max: _('Maximum'), ultra: _('Ultra'), none: _('None')
};
var errors = {
	task_limit: _('All four task slots are in use. Wait for a task to finish or stop one.'),
	writer_busy: _('Another task or terminal can edit this project. Use read-only mode or finish that work first.'),
	steer: _('This task no longer accepts guidance. Your text is still here.'),
	service: _('Could not reach the workspace service. Try refreshing.'),
	host_unavailable: _('Could not start full host control. Check the Codex service and data drive, then retry.'),
	host_busy: _('Another full host session is active. Exit it first or wait for it to expire.'),
	host_expired: _('Full host control expired. Confirm again to start a new session.'),
	host_unsupported: _('This command is unavailable in full host control. Use the terminal for Git operations.'),
	access: _('Your LuCI session is unavailable. Sign in to iStoreOS again.'),
	origin: _('The request origin could not be verified. Check the remote domain and proxy settings.'),
	csrf: _('Your sign-in details have changed. Refresh the page and try again.'),
	permission: _('Your LuCI account lacks permission for this action. Contact your iStoreOS administrator.'),
	volume: _('Choose a writable data drive with enough free space.'),
	server: _('Codex is unavailable. Reopen the workspace and try again.'),
	busy: _('Codex is already working on a task.'),
	signed_out: _('Sign in to ChatGPT to send a task.'),
	invalid: _('Check the task text or selection and try again.'),
	model: _('This model or reasoning level is unavailable. Select another option.'),
	image: _('The image could not be uploaded. Try again or choose another image.'),
	image_invalid: _('The PNG file is damaged. Remove it and choose another image.'),
	image_model: _('Choose a model that supports images.'),
	image_capacity: _('The router is holding other uploads. Wait a moment and try again.'),
	turn: _('This task could not finish. Check your connection and ChatGPT access, then try again.'),
	stop: _('Could not stop the task. Try again.'),
	answer_expired: _('Codex has already moved past this question.'),
	answer_invalid: _('Choose or enter an answer for each question.'),
	history: _('Could not load conversation history. Retrying…'),
	login: _('ChatGPT sign-in failed or expired. Enable device code authorization in ChatGPT, then try again.'),
	logout: _('Could not sign out. Try again.'),
	project: _('Choose a project folder on a data drive that the Codex service account can access.'),
	project_readonly: _('This directory is read only for the Codex service account.'),
	project_changed: _('The working directory changed. Check the path before retrying.'),
	delete: _('Codex could not confirm deletion. Check the conversation list before retrying.'),
	delete_forked: _('Codex still uses this history in a fork. Delete the fork first, including archived forks in /archived.'),
	catalog: _('Could not load the Codex catalog. Try again.'),
	plugin: _('Codex could not change this plugin. Reload the list and try again.'),
	marketplace: _('Could not add this project marketplace. Check its .agents/plugins/marketplace.json file.'),
	review_project: _('Open a Git repository that the Codex service account can access before running /review.'),
	command: _('Codex could not complete this command.')
};
var installSteps = {
	download: _('Downloading Codex…'),
	verify: _('Verifying the download…'),
	extract: _('Installing to the data drive…'),
	prepare: _('Preparing the workspace…')
};
var activities = {
	thinking: _('Codex is working…'),
	responding: _('Codex is responding…'),
	command: _('Running a workspace command…'),
	editing: _('Updating workspace files…'),
	review: _('Reviewing uncommitted changes…'),
	compact: _('Compacting the conversation…')
};
var slashCommands = {
	search: _('Search chats'), files: _('Files'), terminal: _('Terminal'), git: _('Review changes'),
	automations: _('Automations'), inbox: _('Inbox'), settings: _('Settings'), shortcuts: _('Keyboard shortcuts'),
	usage: _('Usage'), export: _('Export loaded messages'),
	new: _('Start a conversation'), project: _('Change working directory'), model: _('Choose a model'),
	reasoning: _('Choose a reasoning level'), status: _('Show workspace status'),
	skills: _('Browse native skills'), plugins: _('Browse Codex plugins'), apps: _('Browse connected apps'),
	mcp: _('List MCP servers'),
	plan: _('Toggle plan mode'),
	rename: _('Rename this conversation'), fork: _('Fork this conversation'),
	archive: _('Archive this conversation'), delete: _('Permanently delete this conversation'),
	archived: _('Browse archived conversations'),
	review: _('Review uncommitted changes'), compact: _('Compact the conversation')
};
var slashAliases = { skill: 'skills' };
var threadCommands = ['rename', 'fork', 'archive', 'delete', 'review', 'compact'];
var traceLabels = {
	reasoning: _('Reasoning summary'), command: _('Shell command'), files: _('File changes'),
	tool: _('Tool call'), plan: _('Plan'), search: _('Web search'), agent: _('Subagent activity'),
	compaction: _('Context compacted')
};
var traceStatus = {
	inProgress: _('Running'), completed: _('Completed'), failed: _('Failed'),
	declined: _('Declined'), interrupted: _('Interrupted')
};
var examples = [
	[_('Explore the project'), _('Summarize the workspace and explain how the project is organized.')],
	[_('Review recent changes'), _('Review the current changes in this workspace and list the most important issues.')],
	[_('Plan a test'), _('Suggest a small test plan for this project and explain what each test would cover.')]
];

function button(text: string, handler: (event?: any) => void, variant?: string, disabled?: boolean) {
	var el = E('button', { type: 'button', 'class': 'cx-button cx-' + (variant || 'secondary'), click: handler }, [text]);
	el.disabled = !!disabled;
	return el;
}

function notice(text: string, warning = false) {
	return E('p', { 'class': 'cx-notice' + (warning ? ' cx-warning' : ''), role: warning ? 'alert' : 'status' }, [text]);
}

function actionIcon(name: string, label: string, handler: (event?: any) => void, showLabel = false) {
	const el = button('', handler, showLabel ? 'nav-item' : 'icon-btn');
	el.title = label;
	el.setAttribute('aria-label', label);
	dom.content(el, showLabel ? [icons.create(name), E('span', {}, [label])] : [icons.create(name)]);
	return el;
}

function composing(event) {
	return event.isComposing || event.keyCode === 229;
}

function readOnlyReason(view: WorkspaceView) {
	if (view.plan) return _('Plan mode is read only. Turn it off before allowing edits.');
	if (view.state.canWrite === false)
		return _('Codex cannot write to this folder. Choose the default workspace or save this folder again after updating its permissions.');
	return '';
}

function randomId() {
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), function(byte) {
		return byte.toString(16).padStart(2, '0');
	}).join('');
}

async function uploadImage(entry) {
	var file = entry.file;
	entry.staged = true;
	for (var offset = 0; offset < file.size; offset += chunkSize) {
		var bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer());
		var base64 = btoa(String.fromCharCode.apply(null, bytes));
		var args = [entry.id, file.type, String(file.size), String(offset), base64];
		var result = await invoke('upload', args).catch(function(error) {
			if (isAccessError(error.message)) throw error;
			return { error: 'service' };
		});
		if (!result || result.error === 'service') result = await invoke('upload', args);
		if (!result || result.error) throw new Error(result && result.error || 'image');
	}
}

export function createView(hostMode = false): WorkspaceView {
	const commands = hostMode ? Object.fromEntries(Object.entries(slashCommands).filter(
		([key]) => !['project', 'plan', 'automations', 'inbox', 'plugins', 'git', 'review'].includes(key))) : slashCommands;
	return {
	hostMode,
	load: function() { return callWorkspace(''); },

	render: function(data) {
		var self = this;
		if (self.stopWatching) self.stopWatching();
		self.thread = null;
		self.drafts = new Map();
		self.revision = '';
		self.older = [];
		self.disk = null;
		self.draft = '';
		self.images = [];
		self.submission = null;
		self.model = '';
		self.effort = '';
		self.mode = hostMode ? 'write' : 'read';
		self.plan = false;
		self.lastProject = '';
		self.layout = '';
		self.dialogKey = '';
		self.follow = false;
		self.actionPending = false;
		self.historyPreference = null;
		if (!hostMode) try { self.historyPreference = window.localStorage.getItem(historyPreferenceKey); } catch (error) {}
		self.state = data;
		self.badge = E('span', { 'class': 'cx-badge', role: 'status' });
		self.feedback = E('div', { 'class': 'cx-feedback', 'aria-live': 'polite' });
		self.body = E('div', { 'class': 'cx-body' });
		self.root = E('section', { 'class': 'cx-app', 'aria-label': _('Codex workspace') }, [
			E('div', { 'class': 'cx-header' }, [
				E('div', { 'class': 'cx-brand' }, [icons.create('codex'), E('h1', {}, [_('Codex workspace')])]),
				self.badge
			]),
			self.body
		]);
		self.paint(data);

		self.watch(self.root);
		return self.root;
	},

	watch: function(root: HTMLElement) {
		let timer, stopped = false;
		const inBackground = () => {
			if (hostMode) return true;
			try { return this.anyActive() && window.localStorage.getItem('cx.notify') === 'true'; }
			catch { return false; }
		};
		const observer = new ResizeObserver(() => this.paintHistoryVisibility());
		observer.observe(root);
		const schedule = () => {
			window.clearTimeout(timer);
			if (stopped || (document.hidden && !inBackground())) return;
			timer = window.setTimeout(async () => {
				if (!root.isConnected) return this.stopWatching();
				await this.refresh(true);
				schedule();
			}, this.offline || this.state.error ? 3000 : 120);
		};
		const resume = () => {
			if (document.hidden && !inBackground()) { window.clearTimeout(timer); this.waiting?.abort(); }
			else if (!stopped) { this.refresh(); schedule(); }
		};
		this.stopWatching = () => {
			stopped = true;
			this.waiting?.abort();
			observer.disconnect();
			window.clearTimeout(timer);
			window.removeEventListener('pageshow', resume);
			document.removeEventListener('visibilitychange', resume);
			this.desk?.dispose();
			this.releaseImages();
		};
		document.addEventListener('visibilitychange', resume);
		window.addEventListener('pageshow', resume);
		schedule();
	},

	refresh: async function(wait = false) {
		if (wait && this.waiting) return this.refreshing;
		this.waiting?.abort();
		const controller = this.waiting = new AbortController();
		const requested = this.thread || '';
		const pending = this.refreshing = callWorkspace(requested, wait ? this.revision : '', controller.signal);
		try {
			const data = await pending;
			if (controller.signal.aborted || !this.root.isConnected || (this.thread || '') !== requested) return;
			if (data.unchanged) { this.desk?.refreshBranch(); return; }
			this.revision = data.revision || '';
			this.paint(data);
		} finally {
			if (this.waiting === controller) this.waiting = this.refreshing = null;
		}
	},

	refreshSelection: function() {
		this.revision = '';
		window.setTimeout(() => this.refresh(), 0);
	},

	releaseImages: function() {
		for (const image of this.images) URL.revokeObjectURL(image.url);
		for (const entry of this.drafts.values()) {
			for (const image of entry.images) URL.revokeObjectURL(image.url);
		}
		this.images = [];
		this.drafts.clear();
	},

	action: function(method, args, after, control, confirmed) {
		var self = this;
		if (self.actionPending) return;
		self.actionPending = true;
		if (control) control.disabled = true;
		dom.content(self.feedback, []);
		self.updateComposer();
		return Promise.resolve().then(function() {
			return typeof args === 'function' ? args() : args;
		}).then(function(values) { return invoke(method, values); }).then(function(result) {
			if (!result || typeof result !== 'object') throw new Error('service');
			if (result.error) throw new Error(result.error);
			if (after) after(result);
		}).catch(function(error) {
			if (confirmed && confirmed()) return;
			const warning = notice(errors[error.message] || errors.service, true);
			if (self.panelModal && self.panel) {
				self.panel.querySelector('.cx-panel-error')?.remove();
				warning.classList.add('cx-panel-error');
				self.panel.querySelector('.cx-panel-heading')?.after(warning);
			} else dom.content(self.feedback, warning);
		}).finally(function() {
			self.actionPending = false;
			if (control) control.disabled = false;
			self.updateComposer();
			return self.refresh();
		});
	},

	paint: function(data) {
		var previous = this.state;
		// Keep drafts visible when the connection drops. The banner is cleared on recovery.
		if (['service', 'busy'].includes(data.error) && previous && !previous.error) {
			if (!this.offline) {
				this.offline = true;
				this.badge.textContent = _('Offline');
				this.badge.classList.remove('cx-online');
				dom.content(this.feedback, E('div', { 'class': 'cx-actions' }, [
					notice(_('Connection interrupted. Retrying…'), true),
					button(_('Retry now'), this.refresh.bind(this), 'quiet')
				]));
			}
			this.updateComposer();
			return;
		}
		if (this.offline && !data.error) {
			this.offline = false;
			dom.content(this.feedback, []);
		}
		this.state = data;
		if (this.catalog && this.catalog.version !== data.catalogVersion) this.catalog = null;
		var ready = !data.error && data.serverState === 'ready' && data.auth.state === 'connected';
		// A restart can emit a snapshot without a path between two connected snapshots.
		const signedOut = data.auth?.state === 'signed_out' || isAccessError(data.error);
		const projectChanged = ready && this.lastProject && data.project && this.lastProject !== data.project;
		if (signedOut) this.lastProject = '';
		else if (ready && data.project) this.lastProject = data.project;
		if (projectChanged || signedOut) {
			this.references = new Map();
			this.releaseImages();
			this.draft = this.thread = '';
			this.olderCursor = null;
			this.mode = hostMode ? 'write' : 'read';
			this.follow = this.plan = false;
			this.older = [];
			this.submission = null;
			dom.content(this.feedback, []);
			if (this.desk) this.desk.lastPrompt = '';
			if (this.composer) {
				this.prompt.value = '';
				dom.content(this.imageStatus, []);
				this.closePanel(true);
				this.paintImages();
			}
		}
		var current = data.current;
		var selection = this.thread;
		if (ready && this.submission) {
			const receipt = [...(data.tasks || []), current].find(t => t?.submission === this.submission.id && t.thread);
			if (receipt) this.completeSubmission(this.submission, receipt.thread);
		}
		if (ready && this.thread === null) this.thread = (this.active() && current.thread) || '';
		if (ready && this.follow && current && current.thread) {
			if (this.thread !== current.thread) {
				this.desk?.navigate(current.thread, false);
				this.thread = current.thread;
				this.older = [];
				this.olderCursor = null;
			}
			if (!this.active()) this.follow = false;
		}
		if (ready && this.thread && !data.threads.some(function(thread) { return thread.id === this.thread; }, this) &&
			(!current || current.thread !== this.thread)) {
			this.thread = '';
			this.older = []; this.olderCursor = null;
			data.turns = [];
			data.historyState = '';
		}
		if (this.thread && this.thread !== selection) {
			data.turns = [];
			data.historyState = 'loading';
			this.refreshSelection();
		}

		var label = ready ? _('ChatGPT connected') : data.error ? _('Offline') :
			data.serverState === 'ready' ? _('Sign-in required') :
			data.state === 'installed' ? _('Runtime installed') : _('Setup required');
		if (this.badge.textContent !== label) {
			this.badge.textContent = label;
			this.badge.classList.toggle('cx-online', ready);
		}

		var layout = ready ? 'conversation' : 'setup';
		if (this.layout !== layout) {
			this.layout = layout;
			this.root.classList.toggle('cx-is-workspace', ready);
			this.dialogKey = '';
			this.threadKey = '';
			this.transcriptKey = '';
			this.modelKey = '';
			this.suggestionsKey = '';
			this.catalog = null;
			this.panelMode = '';
			this.panelModal = this.split = false;
			this.composer = null;
			this.desk?.dispose();
			this.desk = null;
			this.hasUnsavedFile = null;
			if (!ready) this.root.querySelector('.cx-header').appendChild(this.badge);
			dom.content(this.body, ready ? this.conversation() : []);
		}
		if (ready) this.paintConversation();
		else this.paintSetup();
	},

	paintSetup: function() {
		var self = this;
		var data = self.state;
		var key = JSON.stringify([data.error, data.state, data.serverState, data.installState, data.auth,
			(data.volumes || []).map(function(disk) { return [disk.mount, disk.eligible]; })]);
		if (key === self.dialogKey) return;
		self.dialogKey = key;
		var title, summary, content = [];
		var installed = data.state === 'installed';
		var auth = data.auth || {};
		var progress = installSteps[data.installState];
		if (data.error || data.state === 'unsupported') {
			title = data.error ? _('Workspace unavailable') : _('Unsupported device');
			summary = data.error ? errors[data.error] : _('This build requires iStoreOS 24.10 or 25.12 on x86_64.');
			content.push(isAccessError(data.error) ? E('a', { 'class': 'cx-button cx-primary',
				href: '/cgi-bin/luci/admin/services/codex-istore/web' }, [data.error === 'access' ? _('Sign in to iStoreOS') : _('Refresh')])
				: button(_('Refresh'), function() { self.refresh(); }));
			if (data.error === 'origin') content.push(E('a', {
				'class': 'cx-button', href: '/cgi-bin/luci/admin/services/codex-istore', target: '_blank', rel: 'noopener noreferrer'
			}, [_('Remote access') + ' ↗']));
		} else if (hostMode && data.serverState !== 'ready') {
			title = _('Full host control');
			summary = data.serverState === 'starting' ? _('Preparing the host session…') : errors.host_unavailable;
			content.push(button(_('Refresh'), function() { self.refresh(); }));
		} else if (!hostMode && (!installed || data.serverState !== 'ready')) {
			title = installed ? _('Prepare the workspace') : _('Set up Codex');
			summary = installed ? _('The installed runtime is reused for this workspace.') :
				_('Install the Codex runtime to a mounted data drive and connect your ChatGPT account.');
			if (progress || data.serverState === 'starting' || (installed && data.serverState === 'idle')) {
				content.push(notice(progress || _('Checking the workspace sandbox…')));
				content.push(E('progress', { 'aria-label': progress || _('Checking the workspace sandbox…') }));
			} else if (installed) {
				content.push(notice(data.serverState === 'storage' ? _('The workspace folders are unavailable. Check the data drive and service account.') :
					data.serverState === 'sandbox' ? _('The device could not start the Codex sandbox. Check user namespace support.') :
					_('Could not start Codex. Check the data drive and try again.'), true));
				content.push(button(_('Retry workspace'), function(event) { self.action('setup', [''], null, event.currentTarget); }, 'primary'));
			} else {
				var drives = data.volumes || [];
				var first = drives.find(function(drive) { return drive.eligible; });
				if (data.state === 'unavailable')
					content.push(notice(_('The previously selected drive is unavailable. Reconnect it or choose a drive to continue.'), true));
				if (data.installState === 'failed')
					content.push(notice(_('Installation failed. Check the drive and internet connection, then retry.'), true));
				var select = E('select', { id: 'cx-volume' }, [
					E('option', { value: '' }, [first && data.state === 'missing' ? _('Automatic') + ' · ' + first.mount : _('Choose a data drive')])
				].concat(drives.map(function(drive) {
					return E('option', { value: drive.mount, disabled: drive.eligible ? null : '' },
						[drive.mount + ' · ' + (drive.free / Math.pow(1024, 3)).toFixed(1) + ' GiB']);
				})));
				if (drives.some(function(drive) { return drive.mount === self.disk && drive.eligible; }))
					select.value = self.disk;
				var install = button(data.installState === 'failed' ? _('Retry setup') : _('Set up in one click'), function(event) {
					self.action('setup', [select.value], null, event.currentTarget);
				}, 'primary', !first || (data.state === 'unavailable' && !select.value));
				select.addEventListener('change', function() {
					self.disk = select.value;
					install.disabled = !first || (data.state === 'unavailable' && !select.value);
				});
				content.push(E('div', { 'class': 'cx-field' }, [E('label', { for: 'cx-volume' }, [_('Data drive')]), select]));
				if (!first) content.push(notice(_('Mount a writable data drive with at least 2 GiB free.'), true));
				content.push(E('div', { 'class': 'cx-actions' }, [install, button(_('Refresh drives'), function() { self.dialogKey = ''; self.refresh(); }, 'quiet')]));
			}
		} else {
			title = _('Connect ChatGPT');
			summary = _('Enable device code authorization in ChatGPT security settings, then sign in from this browser.');
			if (auth.error) content.push(notice(errors[auth.error] || errors.login, true));
			if (auth.state === 'code') {
				content.push(E('div', { 'class': 'cx-code' }, [
					E('span', {}, [_('One-time device code')]), E('code', {}, [auth.code])
				]));
				content.push(E('p', { 'class': 'cx-muted' }, [_('Enter the code on the OpenAI page. This workspace opens automatically after you sign in.')]));
				content.push(E('div', { 'class': 'cx-actions' }, [
					E('a', { 'class': 'cx-button cx-primary', href: auth.url, target: '_blank', rel: 'noopener noreferrer' }, [_('Open ChatGPT sign-in'), ' ↗']),
					button(_('Cancel'), function(event) { self.action('cancel_login', [], null, event.currentTarget); })
				]));
			} else if (auth.state === 'signed_out') {
				content.push(button(_('Get a device code'), function(event) { self.action('login', [], null, event.currentTarget); }, 'primary'));
			} else {
				content.push(notice(auth.state === 'starting' ? _('Requesting a device code…') : _('Updating sign-in…')));
			}
		}

		dom.content(self.body, E('div', { 'class': 'cx-onboarding' }, [
			E('div', { 'class': 'cx-setup' }, [
				E('h2', {}, [title]),
				E('p', { 'class': 'cx-intro' }, [summary]),
				E('div', { 'class': 'cx-setup-content' }, content.concat(self.feedback))
			])
		]));
	},

	anyActive: function() {
		return (this.state.tasks?.length || 0) > 0 || this.active();
	},

	active: function() {
		var current = this.state.current;
		if (this.state.tasks && current && current.thread !== this.thread) return false;
		return current && (current.state === 'running' || current.state === 'stopping');
	},

	icon: function(name) { return icons.create(name); },

	desktopCall: function(command, payload, expected) {
		return extension('desktop', command, payload, expected || this.state.project);
	},

	toolsCall: function(command, payload, expected) {
		return extension('project_tools', command, payload, expected || this.state.project, this.mode);
	},

	automationCall: function(command, payload, expected) {
		return extension('automation', command, payload, expected || this.state.project);
	},

	insertComment: function(text) {
		this.closePanel();
		var value = this.prompt.value;
		this.prompt.value = this.draft = value + (value && !/\s$/.test(value) ? ' ' : '') + text;
		this.updateComposer();
		this.prompt.focus();
	},

	insertFile: function(path) {
		this.prompt.value = this.prompt.value.replace(/(^|\s)@[^\s]*$/, '$1');
		this.insertComment('@' + (/\s/.test(path) ? JSON.stringify(path) : path) + ' ');
	},

	conversation: function() {
		var self = this;
		var desk = self.desk = desktop.create(self, actionIcon, commands, errors);
		self.threadRows = new Map();
		self.threadMenu = '';
		self.threadList = E('ul', { 'class': 'cx-threads' });
		self.newButton = desk.nav('edit', _('New conversation'), 'new');
		self.historyToggle = actionIcon('sidebar', _('Hide history'), function() { self.toggleHistory(); });
		self.historyToggle.setAttribute('aria-controls', 'cx-history');
		self.compactNewButton = actionIcon('edit', _('New conversation'), function() { self.chooseThread(''); });
		self.workspacePath = E('span', { 'class': 'cx-path' });
		self.projectButton = desk.nav('folder', '', 'project');
		self.projectButton.append(self.workspacePath, icons.create('down'));
		self.projectButton.hidden = hostMode;
		self.sidebarHead = E('div', { 'class': 'cx-brand' }, [icons.create('codex'), E('h1', {}, ['Codex'])]);
		self.recentProjects = E('div');
		self.historySidebar = E('aside', { id: 'cx-history', 'class': 'cx-sidebar', 'aria-label': _('Recent conversations') }, [
			self.sidebarHead,
			E('nav', { 'class': 'cx-nav' }, [
				self.newButton, desk.nav('search', _('Search chats'), 'search'),
				hostMode ? null : [desk.nav('inbox', _('Inbox'), 'inbox'), desk.nav('clock', _('Automations'), 'automations'),
					desk.nav('plugin', _('Plugins'), 'plugins')]
			]),
			E('div', { 'class': 'cx-sidebar-scroll' }, [
				hostMode ? null : E('div', { 'class': 'cx-section-title' }, [
					E('h2', {}, [_('Projects')]), actionIcon('plus', _('Open project'), self.editProject.bind(self))
				]),
				hostMode ? null : self.recentProjects, self.threadList,
				desk.nav('more', _('All conversations'), 'search')
			]),
			E('div', { 'class': 'cx-account' }, [desk.nav('settings', _('Settings'), 'settings'), self.badge])
		]);
		self.scrim = button('', self.toggleHistory.bind(self), 'scrim');
		self.scrim.setAttribute('aria-label', _('Hide history'));
		self.transcript = E('div', { 'class': 'cx-transcript', tabindex: '0', 'aria-label': _('Conversation messages') });
		self.projectAlert = E('div', { 'class': 'cx-warning', role: 'status' });
		self.threadTitle = E('h2');
		self.threadMore = actionIcon('more', _('Conversation actions'), function() { desk.threadMenu(self.thread); });
		self.activity = E('div', { 'class': 'cx-activity', role: 'status' });
		self.jumpTask = actionIcon('activity', _('Go to running task'), function() {
			if (self.state.current?.thread) self.chooseThread(self.state.current.thread);
		}, true);
		self.jumpTask.hidden = true;
		self.inputPanel = E('div', { 'class': 'cx-user-input', hidden: '' });
		self.inputToken = '';
		self.inputSubmit = null;
		self.prompt = E('textarea', {
			id: 'cx-prompt', rows: '2', maxlength: '12000', enterkeyhint: 'send',
			placeholder: _('Ask Codex anything. @ for files, / for commands'),
			'aria-label': _('Task for Codex')
		});
		self.prompt.value = self.draft;
		self.prompt.addEventListener('input', function() {
			self.draft = self.prompt.value;
			self.updateSuggestions();
			self.updateComposer();
		});
		self.prompt.addEventListener('keydown', self.composerKeydown.bind(self));
		self.prompt.addEventListener('paste', function(event) {
			var images = Array.from<File>(event.clipboardData ? event.clipboardData.files : []).filter(function(file) {
				return imageTypes.indexOf(file.type) >= 0;
			});
			if (!images.length || self.fileButton.disabled) return;
			if (!event.clipboardData.getData('text/plain')) event.preventDefault();
			self.addImages(images);
		});
		self.modelPicker = E('select', { id: 'cx-model', 'aria-label': _('Model'), title: _('Model') });
		self.modelPicker.addEventListener('change', function() {
			self.model = self.modelPicker.value;
			self.effort = '';
			self.paintModels();
			desk.saveModel();
		});
		self.effortPicker = E('select', { id: 'cx-effort', 'aria-label': _('Reasoning level'), title: _('Reasoning level') });
		self.effortPicker.addEventListener('change', function() { self.effort = self.effortPicker.value; desk.saveModel(); });
		self.imagePicker = E('input', { type: 'file', accept: imageTypes.join(','), multiple: '', hidden: '' });
		self.imagePicker.addEventListener('change', function() {
			self.addImages(Array.from(self.imagePicker.files || []));
			self.imagePicker.value = '';
		});
		self.fileButton = actionIcon('plus', _('Add context'), function() { desk.addContext(); });
		self.imageList = E('ul', { 'class': 'cx-images', 'aria-label': _('Image attachments') });
		self.imageStatus = E('div', { 'class': 'cx-image-status', 'aria-live': 'polite' });
		self.imageHint = E('p', { 'class': 'cx-image-hint', role: 'status', hidden: '' }, [errors.image_model]);
		self.modeReason = E('span');
		self.modeDirectory = button(_('Change directory'), self.editProject.bind(self), 'quiet');
		self.modeHint = E('div', { id: 'cx-mode-hint', class: 'cx-mode-hint cx-muted', role: 'status', hidden: '' },
			[self.modeReason, self.modeDirectory]);
		self.modePicker = E('select', { id: 'cx-mode', 'aria-label': _('Access'), title: _('Access'), 'aria-describedby': 'cx-mode-hint' }, [
			hostMode ? null : [E('option', { value: 'read' }, [_('Read only')]), E('option', { value: 'write' }, [_('Allow workspace edits')])],
			hostMode || canOpenHost() ? E('option', {value:'host'}, [_('Full host control')]) : null
		]);
		self.modePicker.addEventListener('change', function() {
			if (hostMode) return;
			if (self.modePicker.value === 'host') {
				self.modePicker.value = self.mode;
				const href = '/cgi-bin/luci/admin/services/codex-istore/web#host';
				window.open(href, '_blank', 'noopener,noreferrer');
				dom.content(self.feedback, E('a', {class:'cx-button cx-quiet', href, target:'_blank', rel:'noopener noreferrer'},
					[_('Confirm full host control in a new tab'), ' ↗']));
				return;
			}
			if (self.panelMode === 'tools' && self.closePanel() === false) { self.modePicker.value = self.mode; return; }
			self.mode = self.modePicker.value;
			self.updateComposer();
		});
		self.panel = E('section', { 'class': 'cx-command-panel', hidden: '' });
		self.panelShade = E('div', { 'class': 'cx-shade', hidden: '', click: function(event) {
			if (event.target === self.panelShade) self.closePanel();
		} }, [self.panel]);
		self.planButton = actionIcon('plan', _('Plan mode'), function() { self.runSlash('plan'); }, true);
		self.planButton.hidden = hostMode;
		self.sendButton = actionIcon('send', _('Send'), function() { self.sendPrompt(); });
		self.sendButton.classList.add('cx-send');
		self.stopButton = actionIcon('stop', _('Stop task'), function(event) {
			if (self.state.current)
				self.action('stop', [self.state.current.thread, self.state.current.task || ''], null, event.currentTarget);
		});
		self.stopButton.classList.add('cx-send');
		self.steerButton = actionIcon('send', _('Steer task'), function() { desk.steer(); }, true);
		self.branchButton = desk.nav('git', '', 'git');
		self.contextButton = actionIcon('activity', _('Usage'), function() { desk.usage(); });
		self.jump = actionIcon('down', _('Jump to latest'), function() { self.transcript.scrollTop = self.transcript.scrollHeight; });
		self.jump.classList.add('cx-jump');
		self.jump.hidden = true;
		self.transcript.addEventListener('scroll', function() {
			var area = self.transcript;
			self.jump.hidden = area.scrollHeight - area.clientHeight - area.scrollTop < 100;
		});
		self.welcome = E('div', { 'class': 'cx-empty' }, [
			E('h3', {}, [_('What are you working on?')])
		]);
		self.examples = hostMode ? E('div') : E('div', { 'class': 'cx-examples' }, examples.map(function(example, index) {
			return actionIcon(['folder', 'diff', 'plan'][index], example[0], function() {
				self.prompt.value = self.draft = example[1];
				self.updateComposer();
				self.prompt.focus();
			}, true);
		}));
		function picker(select) { return E('div', { 'class': 'cx-picker' }, [select, icons.create('down')]); }
		self.composer = E('div', { 'class': 'cx-compose' }, [
			self.jump, self.welcome, self.projectAlert, self.feedback, self.activity, self.jumpTask, self.inputPanel,
			E('div', { 'class': 'cx-input' }, [
				self.imagePicker, self.imageList, self.imageStatus, self.imageHint, self.prompt,
				E('div', { 'class': 'cx-input-tools' }, [
					self.fileButton, self.planButton,
					E('div', { 'class': 'cx-options' }, [
						picker(self.modelPicker), picker(self.effortPicker), self.steerButton, self.sendButton, self.stopButton
					])
				])
			]),
			E('div', { 'class': 'cx-compose-footer' }, [
				self.projectButton, self.branchButton,
				E('div', { 'class': 'cx-mode' }, [icons.create('shield'), picker(self.modePicker)]), self.contextButton
			]),
			self.modeHint, self.examples
		]);
		self.paintImages();
		self.menuDock = E('div', { 'class': 'cx-history-tools' });
		self.backButton = actionIcon('back', _('Back'), function() { desk.go(-1); });
		self.nextButton = actionIcon('right', _('Forward'), function() { desk.go(1); });
		self.chat = E('div', { 'class': 'cx-chat' }, [
			E('div', { 'class': 'cx-chat-header' }, [
				self.menuDock, self.compactNewButton, self.backButton, self.nextButton, self.threadTitle, self.threadMore,
				E('div', { 'class': 'cx-actions' }, [
					actionIcon('folder', _('Files'), function() { self.runSlash('files'); }),
					actionIcon('terminal', _('Terminal'), function() { self.runSlash('terminal'); }),
					hostMode ? null : actionIcon('diff', _('Review changes'), function() { self.runSlash('git'); }),
					actionIcon('command', _('Command menu'), function() { desk.palette(); })
				])
			]),
			self.transcript, self.composer
		]);
		self.workspace = E('div', { 'class': 'cx-workspace' }, [
			self.historySidebar, self.scrim, self.chat, self.panelShade
		]);
		desk.mount();
		self.paintHistoryVisibility();
		return self.workspace;
	},

	paintHistoryVisibility: function() {
		if (!this.composer || !this.workspace || !this.historySidebar) return;
		var narrow = this.root.clientWidth && this.root.clientWidth <= compactWidth;
		var open = narrow ? !!this.drawerOpen : this.historyPreference !== 'closed';
		if (!narrow) this.drawerOpen = false;
		this.historySidebar.hidden = !open;
		this.scrim.hidden = !narrow || !open;
		this.compactNewButton.hidden = open;
		var dock = open ? this.sidebarHead : this.menuDock;
		if (this.historyToggle.parentNode !== dock) dock.appendChild(this.historyToggle);
		this.historyToggle.setAttribute('aria-expanded', String(open));
		this.historyToggle.title = open ? _('Hide history') : _('Show history');
		this.historyToggle.setAttribute('aria-label', this.historyToggle.title);
		this.workspace.classList.toggle('cx-history-hidden', !open);
		if (this.panelMode === 'tools') this.syncTools();
		this.chat.inert = (!!narrow && open) || !!this.panelModal;
	},

	toggleHistory: function() {
		if (this.root.clientWidth <= compactWidth) this.drawerOpen = !this.drawerOpen;
		else {
			this.historyPreference = this.historySidebar.hidden ? 'open' : 'closed';
			if (!hostMode) try { window.localStorage.setItem(historyPreferenceKey, this.historyPreference); } catch (error) {}
		}
		this.paintHistoryVisibility();
		this.historyToggle.focus();
	},

	threadRow: function(thread) {
		var self = this;
		var id = thread.id;
		var title = thread.title || _('Untitled conversation');
		var select = button(title, function() { self.chooseThread(id); }, 'thread');
		select.title = title;
		if (id === self.thread) select.setAttribute('aria-current', 'true');
		var menu = actionIcon('more', _('Actions for %s').replace('%s', function() { return title; }), function() {
			self.desk.threadMenu(id);
		});
		var row = { select: select, menu: menu };
		self.threadRows.set(id, row);
		var time = self.desk.time(thread.updatedAt);
		var el = E('li', { 'class': 'cx-thread-row', 'data-cx-thread': id }, [
			select, E('span', { 'class': 'cx-time' }, [time]), menu
		]);
		el.addEventListener('contextmenu', function(event) { event.preventDefault(); self.desk.threadMenu(id); });
		return el;
	},

	paintModels: function() {
		var models = this.state.models || [];
		var model = models.find(function(item) { return item.id === this.model; }, this) ||
			models.find(function(item) { return item.default; }) || models[0];
		if (!model && this.model) this.pendingModel = { id: this.model, effort: this.effort };
		if (model && this.pendingModel) {
			model = models.find(item => item.id === this.pendingModel.id) || model;
			this.effort = this.pendingModel.effort;
			this.pendingModel = null;
		}
		this.model = model ? model.id : '';
		var efforts = model ? model.efforts : [];
		if (efforts.indexOf(this.effort) < 0)
			this.effort = model && efforts.indexOf(model.effort) >= 0 ? model.effort : efforts[0] || '';
		var key = JSON.stringify([models, this.model, this.effort, this.state.modelState]);
		if (this.modelKey !== key) {
			this.modelKey = key;
			dom.content(this.modelPicker, models.length ? models.map(function(item) {
				return E('option', { value: item.id }, [item.name]);
			}) : E('option', { value: '' }, [this.state.modelState === 'loading' ? _('Loading models…') : _('Codex default')]));
			this.modelPicker.value = this.model;
			dom.content(this.effortPicker, efforts.length ? efforts.map(function(effort) {
				return E('option', { value: effort }, [effortLabels[effort] || effort]);
			}) : E('option', { value: '' }, [_('Automatic')]));
			this.effortPicker.value = this.effort;
		}
		this.imageUnsupported = model && model.image === false;
		this.updateComposer();
	},

	addImages: function(files) {
		var self = this;
		var rejected = false;
		files.forEach(function(file) {
			if (self.images.length >= 3 || !file.size || file.size > imageLimit || imageTypes.indexOf(file.type) < 0) {
				rejected = true;
				return;
			}
			self.images.push({ file: file, id: randomId(), url: URL.createObjectURL(file) });
		});
		dom.content(self.imageStatus, rejected ? notice(_('Add up to 3 PNG, JPEG, or WebP images, each no larger than 3 MiB.'), true) : []);
		self.paintImages();
	},

	paintImages: function() {
		var self = this;
		dom.content(self.imageList, self.images.map(function(image) {
			var label = _('Remove image') + ' ' + image.file.name;
			var remove = button(_('Remove'), function() {
				var index = self.images.indexOf(image);
				if (index < 0 || self.actionPending) return;
				self.images.splice(index, 1);
				URL.revokeObjectURL(image.url);
				if (image.staged) invoke('upload', [image.id, '', '0', '0', '']).catch(function() {});
				dom.content(self.imageStatus, []);
				self.paintImages();
				self.fileButton.focus();
			}, 'quiet');
			remove.setAttribute('aria-label', label);
			return E('li', {}, [
				E('img', { src: image.url, alt: '' }),
				E('span', {}, [image.file.name]),
				remove
			]);
		}));
		self.updateComposer();
	},

	chooseThread: function(id: string, navigating = false) {
		if (this.actionPending && this.submission) return;
		if (this.closePanel() === false) return;
		if (this.drawerOpen) this.toggleHistory();
		if (id !== this.thread) {
			this.desk.navigate(id, navigating);
			this.drafts.set(this.thread, { text: this.prompt.value, images: this.images, references: this.references });
			const draft = this.drafts.get(id);
			this.drafts.delete(id);
			this.prompt.value = this.draft = draft?.text || '';
			this.images = draft?.images || [];
			this.references = draft?.references || new Map();
			this.paintImages();
			this.thread = id;
			this.follow = false;
			this.older = [];
			this.olderCursor = null;
			this.state.historyCursor = '';
			const task = this.state.tasks?.find(t => t.thread === id);
			if (this.state.tasks) this.state.current = task ? {...task, id:'', items:[], steerable:false} : null;
			this.state.turns = [];
			this.state.historyState = id ? 'loading' : '';
			this.paintConversation();
			this.refreshSelection();
		}
		if (!id) this.prompt.focus();
	},

	closePanel: function(force = false) {
		if (!this.panel || this.panel.hidden) return true;
		if (!force && this.hasUnsavedFile?.() && !window.confirm(_('Discard unsaved file changes?'))) return false;
		this.hasUnsavedFile = null;
		const focus = this.panel.contains(document.activeElement);
		this.panelMode = '';
		this.suggestionsKey = '';
		this.panel.hidden = this.panelShade.hidden = true;
		this.panelModal = this.historySidebar.inert = this.split = false;
		this.workspace.classList.remove('cx-split');
		this.paintHistoryVisibility();
		dom.content(this.panel, []);
		if (focus) (this.returnFocus?.isConnected ? this.returnFocus : this.prompt).focus({ preventScroll: true });
	},

	composerKeydown: function(event) {
		if (composing(event)) return;
		if (this.desk?.composerKey(event)) return;
		if (event.key === 'Escape') this.closePanel();
		if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
		event.preventDefault();
		if (!event.repeat) {
			if (this.active() && !this.steerButton.hidden && !this.prompt.value.startsWith('/')) this.desk.steer();
			else this.sendPrompt();
		}
	},

	syncTools: function() {
		const available = this.root.clientWidth >= 1080;
		this.splitButton.hidden = !available;
		this.split = available && this.preferSplit !== false;
		this.splitButton.setAttribute('aria-pressed', String(this.split));
		this.panelModal = this.historySidebar.inert = this.chat.inert = !this.split;
		this.workspace.classList.toggle('cx-split', this.split);
		this.panel.setAttribute('role', this.split ? 'region' : 'dialog');
		this.panel.setAttribute('aria-modal', String(!this.split));
	},

	showPanel: function(mode: string, title: string, content: Node[] | Node) {
		if (this.hasUnsavedFile?.() && this.closePanel() === false) return;
		const floating = ['commands', 'mention', 'context', 'files-suggest'].includes(mode);
		if (this.drawerOpen) this.toggleHistory();
		if (this.panel.hidden) this.returnFocus = document.activeElement;
		this.panelModal = !floating;
		this.historySidebar.inert = this.chat.inert = !floating;
		this.panelMode = mode;
		this.panelShade.hidden = this.panel.hidden = false;
		this.panelShade.classList.toggle('cx-floating', floating);
		if (floating) {
			const rect = this.prompt.getBoundingClientRect();
			const above = rect.top > window.innerHeight * .42;
			this.panel.style.cssText = 'left:' + rect.left + 'px;width:' + rect.width + 'px;' +
				(above ? 'bottom:' + (window.innerHeight - rect.top + 8) : 'top:' + (rect.bottom + 6)) +
				'px;max-height:' + Math.max(90, (above ? rect.top : window.innerHeight - rect.bottom) - 20) + 'px';
		} else this.panel.removeAttribute('style');
		this.panel.setAttribute('role', floating ? 'region' : 'dialog');
		this.panel.setAttribute('aria-modal', String(!floating));
		this.panel.setAttribute('aria-label', title);
		const close = actionIcon('x', _('Close'), () => this.closePanel());
		this.workspace.classList.remove('cx-split');
		this.split = false;
		if (mode === 'tools') {
			this.splitButton = actionIcon('sidebar', _('Split view'), () => {
				this.preferSplit = !this.split;
				this.syncTools();
			});
			this.syncTools();
		}
		dom.content(this.panel, [
			E('div', { 'class': 'cx-panel-heading' }, [E('strong', {}, [title]), E('div', {class:'cx-actions'}, [mode === 'tools' ? this.splitButton : null, close])]),
			E('div', { 'class': 'cx-panel-body' }, content)
		]);
		if (!floating) close.focus({ preventScroll: true });
	},

	panelInput: function(mode, title, label, value, save, hint) {
		var self = this;
		var input = E('input', { id: 'cx-command-value', type: 'text', value: value, spellcheck: 'false' });
		var submit = function() {
			if (!self.active() && !self.actionPending && !self.offline) save(input.value);
		};
		input.addEventListener('keydown', function(event) {
			if (composing(event)) return;
			if (event.key === 'Enter') { event.preventDefault(); if (!event.repeat) submit(); }
			if (event.key === 'Escape') { self.closePanel(); self.prompt.focus(); }
		});
		self.showPanel(mode, title, [
			hint ? E('p', { 'class': 'cx-muted' }, [hint]) : null,
			E('label', { for: 'cx-command-value' }, [label]),
			E('div', { 'class': 'cx-panel-input' }, [input, button(_('Save'), submit, 'primary')])
		].filter(Boolean));
		input.focus();
	},

	editProject: function() {
		var self = this;
		if (hostMode) return;
		if (self.anyActive() || self.actionPending || self.offline) { dom.content(self.feedback, notice(errors.busy, true)); return; }
		if (self.closePanel() === false) return;
		self.panelInput('project', slashCommands.project, _('Absolute path on the router'), self.state.project, function(value) {
			self.action('change_project', [value], function() { self.closePanel(); });
		}, _('This directory applies to future turns. Clear the path to return to the default workspace.'));
		self.desk.projectPicker(self.panel.querySelector('#cx-command-value'));
	},

	threadCommand: function(command, id, value, archivedTitle) {
		var self = this;
		if (self.state.tasks?.some(task => task.thread === id) || self.actionPending || self.offline || !id) return;
		var thread = self.state.threads.find(function(item) { return item.id === id; });
		var title = archivedTitle || thread?.title || _('Untitled conversation');
		if (command === 'delete' &&
			!window.confirm(_('Permanently delete this conversation and its Codex records? Related subagent conversations will also be deleted.') + '\n\n' + title)) return;
		if (command === 'rename' && !value) {
			self.panelInput('rename', slashCommands.rename, _('Conversation name'), title, function(name) {
				self.threadCommand('rename', id, name.trim());
			});
			return;
		}
		self.action('thread_action', [command, id, value || '', self.state.project || ''], function(result) {
			if (command === 'delete' || command === 'archive') self.desk.unpin(id);
			self.closePanel();
			if (result.thread) self.chooseThread(result.thread);
			else if ((command === 'delete' || command === 'archive') && self.thread === id) self.chooseThread('');
		});
	},

	showCommands: function(query) {
		var self = this;
		var builtins = Object.keys(commands).filter(function(command) { return command.startsWith(query); });
		var entries = builtins.map(function(command) {
			return button('/' + command + ' · ' + slashCommands[command], function() {
				self.runSlash(command);
			}, 'quiet', threadCommands.includes(command) && (!self.thread || self.active()));
		});
		for (var skill of (self.catalog?.skills || []).filter(function(item) { return item.name.startsWith(query); })) {
			entries.push(button('/' + skill.name + (skill.description ? ' · ' + skill.description : ''), function(item) {
				self.chooseSlashSkill(item);
			}.bind(null, skill), 'quiet'));
		}
		self.showPanel('commands', _('Codex commands'), [
			entries.length ? E('div', { 'class': 'cx-command-list' }, entries) : notice(_('No matching Codex commands.'))
		]);
		if (!self.catalog?.skills && !self.offline && !self.menuSkillsRequest) {
			self.loadMenuSkills().then(function(loaded) {
				if (loaded && self.panelMode === 'commands') self.showCommands(self.commandQuery);
			});
		}
		self.commandQuery = query;
	},

	loadMenuSkills: function() {
		var self = this;
		if (self.menuSkillsRequest) return self.menuSkillsRequest;
		var panel = self.panel;
		self.menuSkillsRequest = invoke('catalog', ['skills']).then(function(data) {
			if (!data.skills || self.panel !== panel) return false;
			self.mergeCatalog(data);
			return true;
		}).catch(function() { return false; }).finally(function() { self.menuSkillsRequest = null; });
		return self.menuSkillsRequest;
	},

	resolveSkillCommand: function(draft, name, args) {
		var self = this;
		var available = self.catalog?.skills ? Promise.resolve(true) : self.loadMenuSkills();
		return available.then(function(loaded) {
			if (self.prompt.value !== draft || self.layout !== 'conversation') return;
			var matches = (self.catalog?.skills || []).filter(function(item) { return item.name === name; });
			if (matches.length === 1) return self.chooseSlashSkill(matches[0], args);
			if (matches.length > 1) return self.showCommands(name);
			var message = loaded ? _('Unknown Codex command. Type / to see available commands.') : errors.catalog;
			dom.content(self.feedback, notice(message, true));
		});
	},

	chooseSlashSkill: function(skill, args) {
		var slash = /^\/[\p{L}\p{N}_:-]*(?:[ \t]+([^\r\n]+))?$/u.exec(this.prompt.value);
		if (slash) {
			this.prompt.value = '';
			args ??= slash[1];
		}
		this.insertReference(skill.name, skill.key);
		if (args) {
			this.prompt.value += args;
			this.draft = this.prompt.value;
		}
	},

	runSlash: function(command, value) {
		var self = this;
		if (self.actionPending || self.offline) return;
		if (hostMode && !Object.hasOwn(commands, command)) {
			self.closePanel();
			dom.content(self.feedback, notice(errors.host_unsupported, true));
			return;
		}
		var needsThread = threadCommands.includes(command);
		if (needsThread && (!self.thread || self.active())) {
			dom.content(self.feedback, notice(self.active() ? errors.busy : _('Select a conversation first.'), true));
			return;
		}
		var entered = self.prompt.value.trim().split(/\s+/)[0].slice(1);
		if (self.prompt.value.startsWith('/') &&
			((slashAliases[entered] || entered) === command || /^\/[a-z]*$/.test(self.prompt.value))) {
			self.prompt.value = self.draft = '';
			self.updateComposer();
		}
		if (self.closePanel() === false) return;
		if (self.desk.run(command)) return;
		if (needsThread) self.threadCommand(command, self.thread, value);
		else if (command === 'new') self.chooseThread('');
		else if (command === 'project') self.editProject();
		else if (command === 'model' || command === 'reasoning') self.openChoice(command);
		else if (command === 'plan') {
			self.plan = !self.plan;
			self.updateComposer();
			self.prompt.focus();
		}
		else if (command === 'status') self.showPanel('status', slashCommands.status, [
			E('p', {}, [self.state.project]),
			self.thread ? E('p', { 'class': 'cx-muted' }, [_('Conversation ID') + ' · ' + self.thread]) : null,
			E('p', { 'class': 'cx-muted' }, [_('Model') + ' · ' + (self.modelPicker.selectedOptions?.[0]?.textContent || _('Codex default'))]),
			E('p', { 'class': 'cx-muted' }, [_('Reasoning level') + ' · ' + (effortLabels[self.effort] || _('Automatic'))]),
			E('p', { 'class': 'cx-muted' }, [readOnlyReason(self) || _('Workspace edits available')])
		].filter(Boolean));
		else self.browseCatalog(command);
	},

	openChoice: function(command) {
		var self = this;
		var picker = command === 'model' ? self.modelPicker : self.effortPicker;
		var choices = Array.from<HTMLOptionElement>(picker.options).filter(function(option) { return option.value; });
		self.showPanel(command, slashCommands[command], [
			choices.length ? E('div', { 'class': 'cx-command-list' }, choices.map(function(option) {
				var choice = button(option.textContent, function() {
					picker.value = option.value;
					picker.dispatchEvent(new Event('change'));
					self.closePanel();
					self.prompt.focus();
				}, 'quiet');
				choice.setAttribute('aria-pressed', String(option.value === picker.value));
				return choice;
			})) : notice(command === 'model' && self.state.modelState === 'loading' ? _('Loading models…') : errors.model)
		]);
	},

	mergeCatalog: function(data) {
		this.catalog = Object.assign({}, this.catalog?.version === data.version ? this.catalog : {}, data);
	},

	browseCatalog: function(kind) {
		var self = this;
		var mentioning = kind === 'mention';
		var title = mentioning ? _('Skills and apps') : slashCommands[kind];
		self.showPanel(kind, title, [E('p', { 'class': 'cx-muted' }, [_('Loading from Codex…')])]);
		var display = function(data) {
			if (self.panelMode !== kind) return;
			if (['skills', 'apps', 'mention'].includes(kind)) self.mergeCatalog(data);
			if (mentioning) return self.paintMentions();
			var entries = data[kind] || [];
			var items = entries.map(function(item) {
				if (kind === 'archived') return E('div', { 'class': 'cx-catalog-entry' }, [
					E('p', {}, [item.title || _('Untitled conversation')]),
					E('div', { 'class': 'cx-actions' }, [
						button(_('Restore'), function() { self.threadCommand('unarchive', item.id); }, 'quiet'),
						button(_('Delete'), function() { self.threadCommand('delete', item.id, '', item.title); }, 'danger')
					])
				]);
				if (kind === 'mcp') return E('p', { 'class': 'cx-catalog-entry' }, [item.name + ' · ' + _('Tools') + ' ' + item.tools]);
				if (kind === 'plugins') {
					var status = item.installed ? (item.enabled ? _('Enabled') : _('Disabled')) : _('Available in the Codex catalog');
					return E('div', { 'class': 'cx-catalog-entry' }, [
						E('p', {}, [item.name]),
						E('p', { 'class': 'cx-muted' }, [item.market + ' · ' + status]),
						E('div', { 'class': 'cx-actions' }, [
							!item.installed && item.canInstall ? button(_('Install'), function() { self.managePlugin('install', item); }, 'quiet') : null,
							item.installed && item.canToggle ? button(item.enabled ? _('Disable') : _('Enable'), function() {
								self.managePlugin(item.enabled ? 'disable' : 'enable', item);
							}, 'quiet') : null,
							item.installed ? button(_('Uninstall'), function() { self.managePlugin('remove', item); }, 'quiet') : null
						].filter(Boolean))
					]);
				}
				var name = kind === 'skills' ? item.name : item.slug;
				return button('$' + name + (item.plugin ? ' · ' + item.plugin : '') + (item.description ? ' · ' + item.description : ''), function() {
					self.insertReference(name, item.key);
				}, 'quiet', !name);
			});
			var failed = data[{ skills: 'skillErrors', plugins: 'pluginErrors', apps: 'appErrors' }[kind]];
			self.showPanel(kind, title, [
				kind === 'plugins' ? button(_('Add this project marketplace'), function() { self.managePlugin('add_marketplace'); }, 'secondary') : null,
				failed ? notice(_('Codex could not load part of this catalog.'), true) : null,
				items.length ? E('div', { 'class': 'cx-command-list' }, items)
					: E('p', { 'class': 'cx-muted' }, [_('No entries available.')])
			].filter(Boolean));
		};
		var displayed = false;
		var request = self.action('catalog', [kind], function(data) { displayed = true; display(data); });
		if (request) return request.then(function() {
			if (self.panelMode === kind && !displayed) self.closePanel();
		});
	},

	managePlugin: function(command, item) {
		var self = this;
		if (self.actionPending || self.offline) return;
		if (self.active()) { dom.content(self.feedback, notice(errors.busy, true)); return; }
		var message = command === 'remove' ? _('Uninstall this Codex plugin?') :
			command === 'add_marketplace' ? _('Add the plugin marketplace in this working directory?') :
				['install', 'enable'].includes(command) ? _('Enable the code and tools supplied by this plugin? Only continue if you trust its publisher.') : '';
		if (message && !window.confirm(message + (item ? '\n\n' + item.name : ''))) return;
		var result;
		self.action('plugin_action', [command, item?.key || '', self.state.project || ''], function(data) {
			result = data;
			self.catalog = null;
		}).then(function() {
			if (!result || self.panelMode !== 'plugins') return;
			var request = self.browseCatalog('plugins');
			if (result.appsNeedingAuth && request) request.then(function() {
				dom.content(self.feedback, notice(_('This plugin needs an account connection before its apps can be used.'), true));
			});
		});
	},

	updateSuggestions: function() {
		var text = this.prompt.value;
		if (this.hasUnsavedFile?.()) return;
		if (this.desk.fileSuggestions(text)) return;
		var slash = /^\/([\p{L}\p{N}_:-]*)$/u.exec(text);
		if (slash) return this.showCommands(slash[1]);
		if (/(?:^|\s)\$[\p{L}\p{N}_:-]*$/u.test(text)) {
			if (this.catalog?.skills && this.catalog?.apps) this.paintMentions();
			else if (!this.actionPending && !this.offline) this.browseCatalog('mention');
		} else if (['commands', 'mention'].indexOf(this.panelMode) >= 0) this.closePanel();
	},

	paintMentions: function() {
		var self = this;
		var match = /(?:^|\s)\$([\p{L}\p{N}_:-]*)$/u.exec(self.prompt.value);
		if (!match) return self.closePanel();
		var entries = (self.catalog.skills || []).map(function(skill) {
			return { name: skill.name, key: skill.key, description: [skill.plugin, skill.description].filter(Boolean).join(' · ') };
		}).concat((self.catalog.apps || []).map(function(app) {
			return { name: app.slug, key: app.key, description: app.name };
		}));
		var items = entries.filter(function(item) { return item.name && item.name.indexOf(match[1]) === 0; }).slice(0, 12);
		self.showPanel('mention', _('Skills and apps'), [
			items.length ? E('div', { 'class': 'cx-command-list' }, items.map(function(item) {
				return button('$' + item.name + (item.description ? ' · ' + item.description : ''), function() {
					self.insertReference(item.name, item.key);
				}, 'quiet');
			})) : E('p', { 'class': 'cx-muted' }, [_('No matching skills or apps.')])
		]);
	},

	insertReference: function(name, key) {
		var text = this.prompt.value;
		var fragment = /(^|\s)\$[\p{L}\p{N}_:-]*$/u;
		this.prompt.value = this.draft = fragment.test(text)
			? text.replace(fragment, function(_, space) { return space + '$' + name + ' '; })
			: text + (text && !/\s$/.test(text) ? ' ' : '') + '$' + name + ' ';
		this.references ||= new Map();
		this.references.set(name, key);
		this.closePanel();
		this.updateComposer();
		this.prompt.focus();
	},

	sendPrompt: function() {
		var self = this;
		var draft = self.prompt.value;
		var text = draft.trim();
		if (text === '/') return self.showCommands('');
		var slash = /^\/([\p{L}\p{N}_:-]+)(?:[ \t]+([^\r\n]+))?$/u.exec(text);
		if (slash) {
			if (self.actionPending || self.offline) return;
			var cmd = Object.hasOwn(slashAliases, slash[1]) ? slashAliases[slash[1]] : slash[1];
			if (Object.hasOwn(slashCommands, cmd)) {
				if (!slash[2] || cmd === 'rename') return self.runSlash(cmd, slash[2]);
				dom.content(self.feedback, notice(_('This command does not take an argument. Choose its options in the workspace.'), true));
				return;
			}
			return self.resolveSkillCommand(draft, cmd, slash[2]);
		}
		if (self.sendButton.disabled) {
			if (self.state.tasks?.length >= (self.state.maxTasks || 4)) dom.content(self.feedback, notice(errors.task_limit, true));
			return;
		}
		if (!self.split) self.closePanel();
		var selection = self.thread;
		var thread = selection || '';
		if (new TextEncoder().encode(text).length > 12000) {
			dom.content(self.feedback, notice(_('This task is too long. Shorten it and send again.'), true));
			return;
		}
		var selected = self.images.slice();
		var settings = [thread, text, self.mode, self.model, self.effort];
		settings.push(JSON.stringify(selected.map(function(image) { return image.id; })));
		var names = Array.from(text.matchAll(/(?:^|[^\p{L}\p{N}_$-])\$([\p{L}\p{N}_-]+(?::[\p{L}\p{N}_-]+)?)/gu), function(match) { return match[1]; });
		var references = JSON.stringify(Array.from(new Set(names.map(function(name) { return self.references?.get(name); }).filter(Boolean))));
		var expected = self.state.project || '';
		var collaboration = self.plan ? 'plan' : 'default';
		var key = JSON.stringify(settings.concat(expected, references, collaboration));
		if (!self.submission || self.submission.key !== key)
			self.submission = { id: randomId(), key: key, draft: draft, images: selected, thread: selection };
		var submission = self.submission;
		self.action('send', async function() {
			try {
				for (var image of selected) {
					dom.content(self.imageStatus, notice(_('Uploading image…') + ' ' + image.file.name));
					await uploadImage(image);
				}
			} finally {
				dom.content(self.imageStatus, []);
			}
			return settings.concat(submission.id, expected, references, collaboration);
		}, function(result) { self.completeSubmission(submission, result.thread); }, null, function() { return self.submission !== submission; });
	},

	completeSubmission: function(submission, target?: string) {
		if (this.submission !== submission) return;
		this.submission = null;
		if (this.draft === submission.draft) this.draft = '';
		this.references = new Map();
		if (this.prompt && this.prompt.value === submission.draft) this.prompt.value = '';
		this.images = this.images.filter(function(image) {
			if (submission.images.indexOf(image) < 0) return true;
			URL.revokeObjectURL(image.url);
			return false;
		});
		if (this.composer) this.paintImages();
		dom.content(this.feedback, []);
		this.desk.lastPrompt = submission.draft;
		this.follow = !submission.thread && this.thread === submission.thread;
		if (this.follow && target) {
			this.follow = false;
			this.desk.navigate(target, false);
			this.thread = target;
			this.older = [];
			this.olderCursor = null;
			this.refreshSelection();
		}
	},

	paintUserInput: function(task, request) {
		var self = this;
		var token = request?.token || '';
		if (token === self.inputToken) return;
		self.inputToken = token;
		if (!request && self.inputPanel.contains(document.activeElement)) self.prompt.focus({ preventScroll: true });
		self.inputPanel.hidden = !request;
		self.inputSubmit = null;
		if (!request) {
			dom.content(self.inputPanel, []);
			return;
		}

		var answers = [];
		var fields = request.questions.map(function(question, index) {
			var name = 'cx-answer-' + index;
			var custom = question.other ? E('input', {
				type: question.secret ? 'password' : 'text', id: name + '-text', autocomplete: 'off', maxlength: '1000'
			}) : null;
			var customField = custom ? E('label', { 'class': 'cx-answer-text', for: name + '-text' }, [
				E('span', {}, [question.options.length ? _('Your own answer') : _('Your answer')]), custom
			]) : null;
			var selectors = question.options.map(function(option, optionIndex) {
				return E('input', { type: 'radio', name: name, value: String(optionIndex) });
			});
			var choices = question.options.map(function(option, optionIndex) {
				return E('label', { 'class': 'cx-answer-option' }, [
					selectors[optionIndex], E('span', {}, [
						E('strong', {}, [option.label]),
						option.description ? E('span', { 'class': 'cx-muted' }, [option.description]) : null
					].filter(Boolean))
				]);
			});
			var other = custom && selectors.length ? E('input', { type: 'radio', name: name, value: 'other' }) : null;
			if (other) {
				customField.hidden = true;
				choices.push(E('label', { 'class': 'cx-answer-option' }, [other, E('span', {}, [_('Other')])]));
				other.addEventListener('change', function() { customField.hidden = !other.checked; });
				selectors.forEach(function(radio) {
					radio.addEventListener('change', function() { if (radio.checked) customField.hidden = true; });
				});
			}
			if (customField) choices.push(customField);
			answers.push(function() {
				var choice = selectors.findIndex(function(radio) { return radio.checked; });
				if (choice >= 0) return { option: choice };
				if (custom && (!other || other.checked) && custom.value.trim()) return { text: custom.value };
				return null;
			});
			return E('fieldset', { 'class': 'cx-answer-group' }, [
				E('legend', {}, [question.question]),
				question.header ? E('p', { 'class': 'cx-muted' }, [question.header]) : null
			].filter(Boolean).concat(choices));
		});
		self.inputSubmit = E('button', { type: 'submit', 'class': 'cx-button cx-primary' }, [_('Send answers')]);
		var form = E('form', { submit: function(event) {
			event.preventDefault();
			if (self.actionPending || self.offline || self.inputToken !== token) return;
			var result = answers.map(function(read) { return read(); });
			if (result.some(function(value) { return !value; })) {
				dom.content(self.feedback, notice(errors.answer_invalid, true));
				return;
			}
			self.action('answer', [task, token, JSON.stringify(result)]);
		} }, fields.concat(E('div', { 'class': 'cx-answer-footer' }, [self.inputSubmit])));
		dom.content(self.inputPanel, [
			E('strong', { 'class': 'cx-user-input-heading' }, [_('Codex asks for your input')]), form
		]);
	},

	turnContent: function(turn: Turn, openTrace: Set<string>) {
		var self = this;
		var messages: {role?: string; element: HTMLElement}[] = turn.items.filter(function(item) { return item.text || item.images; }).map(function(item) {
			return { role: item.role, element: E('article', { 'class': 'cx-message cx-message-' + item.role }, [
				E('strong', { 'class': 'cx-sr' }, [item.role === 'agent' ? 'Codex' : _('You')]),
				item.images ? E('p', { 'class': 'cx-muted' }, [_('Image attachments') + ' · ' + item.images]) : null,
				item.role === 'agent'
					? E('div', { 'class': 'cx-message-text cx-markdown' }, [markdown.render(item.text || '')])
					: E('div', { 'class': 'cx-message-text' }, [item.text]),
				self.desk.messageTools(item, turn)
			].filter(Boolean)) };
		});
		var trace = turn.trace || [];
		if (trace.length) {
			var id = turn.id || 'current';
			var details = E('details', { 'class': 'cx-trace', 'data-cx-turn': id }, [
				E('summary', {}, [_('Reasoning and activity') + ' · ' + trace.length]),
				E('ol', {}, trace.map(function(item) {
					var label = traceLabels[item.kind] || traceLabels.tool;
					var modelText = item.kind === 'reasoning' || item.kind === 'plan';
					return E('li', {}, [
						E('strong', {}, [label + (traceStatus[item.status] ? ' · ' + traceStatus[item.status] : '')]),
						item.title ? E('div', { 'class': 'cx-trace-text' + (modelText ? ' cx-message-text cx-markdown' : '') },
							[modelText ? markdown.render(item.title) : item.title]) : null
					].filter(Boolean));
				}))
			]);
			if (openTrace.has(id)) details.setAttribute('open', '');
			var index = messages.findIndex(function(item) { return item.role === 'agent'; });
			messages.splice(index < 0 ? messages.length : index, 0, { element: details });
		}
		return messages.map(function(item) { return item.element; });
	},

	paintConversation: function() {
		var self = this;
		var data = self.state;
		var selection = data.threads.find(function(thread) { return thread.id === self.thread; });
		self.desk.sidebar(data, selection);
		var current = data.current;
		var local = current && (current.thread === self.thread || (!self.thread && self.follow));
		var turns = self.older.filter(turn => !data.turns.some(newer => newer.id === turn.id)).concat(data.turns);
		const cursor = self.olderCursor ?? data.historyCursor;
		self.chat.classList.toggle('cx-new-chat', !self.thread && !local);
		self.welcome.hidden = self.examples.hidden = !!(self.thread || local);
		if (self.thread || local) self.jump.hidden = self.transcript.scrollHeight - self.transcript.clientHeight - self.transcript.scrollTop < 100;
		else self.jump.hidden = true;
		if (local) turns.push({ id: current.id || current.task, items: current.items, trace: current.trace });
		var transcriptKey = JSON.stringify([self.thread, turns, data.historyState, cursor, self.active()]);
		if (transcriptKey !== self.transcriptKey) {
			var activeElement = document.activeElement;
			var markdownControls = 'pre, .cx-markdown-table, .cx-markdown a';
			var focusedMarkdown = self.lastThread === self.thread && self.transcript.contains(activeElement)
				? Array.from<HTMLElement>(self.transcript.querySelectorAll(markdownControls)).indexOf(activeElement as HTMLElement) : -1;
			var markdownScroll = focusedMarkdown >= 0 ? activeElement.scrollLeft : 0;
			var openTrace = new Set(Array.from<HTMLElement>(self.transcript.querySelectorAll('.cx-trace[open]')).map(function(element) {
				return element.getAttribute('data-cx-turn');
			}));
			var focusedTrace = activeElement?.closest('.cx-trace')?.getAttribute('data-cx-turn');
			var stick = self.lastThread !== self.thread ||
				self.transcript.scrollHeight - self.transcript.scrollTop - self.transcript.clientHeight < 64;
			self.transcriptKey = transcriptKey;
			self.lastThread = self.thread;
			var contents = turns.flatMap(function(turn) { return self.turnContent(turn, openTrace); });
			if (data.historyState === 'history') contents.unshift(notice(errors.history, true));
			if (!contents.length && self.thread)
				contents.push(notice(data.historyState === 'loading' ? _('Loading conversation…') : _('No messages yet.')));
			if (cursor) contents.unshift(button(_('Load earlier messages'), event => self.desk.earlier(cursor, event.currentTarget), 'quiet'));
			dom.content(self.transcript, contents);
			self.desk.codeBlocks();
			if (stick) self.transcript.scrollTop = self.transcript.scrollHeight;
			if (focusedMarkdown >= 0) {
				var control = self.transcript.querySelectorAll(markdownControls)[focusedMarkdown];
				if (control) control.scrollLeft = markdownScroll;
				(control || self.transcript).focus({ preventScroll: true });
			} else if (focusedTrace) {
				var details = Array.from<HTMLElement>(self.transcript.querySelectorAll('.cx-trace')).find(function(element) {
					return element.getAttribute('data-cx-turn') === focusedTrace;
				});
				if (details) details.querySelector('summary').focus({ preventScroll: true });
			}
		}

		self.jumpTask.hidden = !(self.active() && !local && current.thread);
		self.paintUserInput(current?.task, local ? current.inputRequest : null);
		var label = local && current.error ? errors[current.error] : current && self.active()
			? (current.state === 'stopping' ? _('Stopping the task…') :
				current.waitingForInput ? _('Waiting for your answer…') : activities[current.activity])
			: local && current.state === 'interrupted' ? _('Task stopped.') : '';
		if (self.activity.textContent !== (label || '')) self.activity.textContent = label || '';
		self.paintModels();
	},

	updateComposer: function() {
		if (!this.composer) return;
		var active = this.active();
		var hasImages = this.images.length > 0;
		var blocked = !!(active || this.actionPending || this.offline);
		this.projectButton.disabled = blocked || this.anyActive();
		this.modePicker.disabled = !!(hostMode || this.actionPending || this.offline);
		this.steerButton.hidden = !(active && this.state.current.steerable && this.state.current.thread === this.thread && !hasImages && this.prompt.value.trim());
		this.steerButton.disabled = !!(this.actionPending || this.offline);
		this.sendButton.hidden = !!active;
		this.prompt.style.height = 'auto';
		this.prompt.style.height = Math.min(180, this.prompt.scrollHeight + 2) + 'px';
		this.examples.hidden = !!(this.thread || this.follow || this.prompt.value || hasImages);
		const reason = readOnlyReason(this);
		if (reason) this.mode = 'read';
		if (!hostMode) {
			this.modePicker.options[1].disabled = !!reason;
			if (this.modePicker.value !== this.mode) this.modePicker.value = this.mode;
		}
		this.modeHint.hidden = !reason;
		if (this.modeReason.textContent !== reason) this.modeReason.textContent = reason;
		this.modeDirectory.hidden = !reason || !!this.plan;
		this.modeDirectory.disabled = this.projectButton.disabled;
		this.planButton.setAttribute('aria-pressed', String(!!this.plan));
		this.planButton.classList.toggle('cx-selected', !!this.plan);
		const full = !active && this.state.tasks?.length >= (this.state.maxTasks || 4);
		this.sendButton.title = full ? errors.task_limit : _('Send');
		this.sendButton.disabled = !!(active || full || this.actionPending || this.offline ||
			(this.imageUnsupported && hasImages) || (!hasImages && !this.prompt.value.trim()));
		this.fileButton.disabled = !!(this.actionPending || this.offline);
		this.modelPicker.disabled = this.actionPending || !(this.state.models || []).length;
		this.effortPicker.disabled = this.actionPending || !this.effort;
		this.imageHint.hidden = !(this.imageUnsupported && hasImages);
		this.stopButton.hidden = !active || !this.jumpTask.hidden;
		this.stopButton.disabled = !!(this.actionPending || this.offline || (active && this.state.current.state === 'stopping'));
		if (this.inputSubmit) this.inputSubmit.disabled = this.stopButton.disabled;
	},
	} as unknown as WorkspaceView;
}
