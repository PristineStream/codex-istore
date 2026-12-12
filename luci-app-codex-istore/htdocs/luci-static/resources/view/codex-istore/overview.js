'use strict';
'require view';
'require rpc';
'require request';
'require dom';
'require codex-istore.markdown as markdown';

var object = 'luci.codex-istore';
var params = {
	workspace: ['thread'], setup: ['volume'], login: [], cancel_login: [], logout: [],
	send: ['thread', 'text', 'mode', 'model', 'effort', 'images', 'submission', 'expected', 'references', 'collaboration'], stop: ['thread', 'task'],
	answer: ['task', 'token', 'answers'],
	upload: ['upload', 'type', 'size', 'offset', 'data'],
	change_project: ['path'], thread_action: ['command', 'thread', 'value', 'expected'], catalog: ['kind'],
	plugin_action: ['command', 'key', 'expected']
};
var calls = {};
Object.entries(params).forEach(function(entry) {
	calls[entry[0]] = rpc.declare({ object: object, method: entry[0], params: entry[1], reject: true, nobatch: true });
});
var directRpc = false;
var requestId = 0;
var longActions = ['thread_action', 'plugin_action'];
var imageTypes = ['image/png', 'image/jpeg', 'image/webp'];
var imageLimit = 3 * 1024 * 1024;
var chunkSize = 20 * 1024;
var historyPreferenceKey = 'codex-istore.history-sidebar';
var compactWidth = 660;
var effortLabels = {
	minimal: _('Minimal'), low: _('Low'), medium: _('Medium'), high: _('High'),
	xhigh: _('Extra high'), max: _('Maximum'), ultra: _('Ultra'), none: _('None')
};
var errors = {
	service: _('Could not reach the workspace service. Try refreshing.'),
	access: _('Opening the workspace requires LuCI administrator access.'),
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
	project: _('Enter an accessible project directory on a data drive, such as /mnt/sata2-4/my-project.'),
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

function button(text, handler, variant, disabled) {
	var el = E('button', { type: 'button', 'class': 'cx-button cx-' + (variant || 'secondary'), click: handler }, [text]);
	el.disabled = !!disabled;
	return el;
}

function notice(text, warning) {
	return E('p', { 'class': 'cx-notice' + (warning ? ' cx-warning' : ''), role: warning ? 'alert' : 'status' }, [text]);
}

function mark() {
	return E('span', { 'class': 'cx-mark', 'aria-hidden': 'true' }, ['›_']);
}

function callDirect(method, values) {
	var args = {};
	params[method].forEach(function(key, index) { args[key] = values[index]; });
	var id = ++requestId;
	return request.post(L.url('admin', 'ubus'), {
		jsonrpc: '2.0', id: id, method: 'call', params: [rpc.getSessionID(), object, method, args]
	}, { nobatch: true, credentials: true, timeout: longActions.includes(method) ? 27000 : 9000 }).then(function(response) {
		if (response.status === 401 || response.status === 403) throw new Error('access');
		if (!response.ok) throw new Error('service');
		var message = response.json();
		if (message.error && message.error.code === -32002 || message.result && message.result[0] === 6)
			throw new Error('access');
		if (message.id !== id || !Array.isArray(message.result) || message.result[0] !== 0)
			throw new Error('service');
		return message.result.length > 1 ? message.result[1] : 0;
	});
}

function invoke(method, args) {
	var longAction = longActions.includes(method) && typeof request !== 'undefined' && typeof request.post === 'function' &&
		typeof rpc.getSessionID === 'function';
	var result = directRpc || longAction ? callDirect(method, args) : calls[method].apply(null, args);
	return result.then(function(data) {
		// uhttpd serializes an empty ubus success as [0]. LuCI returns that 0.
		return data === 0 && method !== 'workspace' ? {} : data;
	});
}

function isAccessError(error) {
	return /^(access)$|ubus code 6:|HTTP error 40[13]:|error -32002:/.test(error.message);
}

function composing(event) {
	return event.isComposing || event.keyCode === 229;
}

function callWorkspace(thread) {
	var preferred = directRpc;
	function validate(data) {
		if (!data || typeof data !== 'object' || (!data.error && !data.auth)) throw new Error('service');
		return data;
	}
	return invoke('workspace', [thread]).then(validate).catch(function(error) {
		var bootstrap = !preferred && typeof rpc.getSessionID === 'function' &&
			rpc.getSessionID() === '00000000000000000000000000000000';
		if (isAccessError(error) && !bootstrap) return { error: 'access' };
		if (!preferred && typeof rpc.getSessionID !== 'function') return { error: 'service' };
		var fallback = preferred ? calls.workspace(thread) : callDirect('workspace', [thread]);
		return fallback.then(validate).then(function(data) {
			if (!data.error) directRpc = !preferred;
			return data;
		}).catch(function(next) {
			return { error: isAccessError(next) ? 'access' : 'service' };
		});
	});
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
			if (isAccessError(error)) throw new Error('access');
			return { error: 'service' };
		});
		if (!result || result.error === 'service') result = await invoke('upload', args);
		if (!result || result.error) throw new Error(result && result.error || 'image');
	}
}

return view.extend({
	load: function() { return callWorkspace(''); },

	render: function(data) {
		var self = this;
		if (self.stopWatching) self.stopWatching();
		self.thread = null;
		self.disk = null;
		self.draft = '';
		self.images = [];
		self.submission = null;
		self.model = '';
		self.effort = '';
		self.mode = 'read';
		self.layout = '';
		self.dialogKey = '';
		self.follow = false;
		self.actionPending = false;
		self.historyPreference = null;
		try { self.historyPreference = window.localStorage.getItem(historyPreferenceKey); } catch (error) {}
		self.state = data;
		self.badge = E('span', { 'class': 'cx-badge', role: 'status' });
		self.headerAction = E('div', { 'class': 'cx-header-action' });
		self.headerHistory = E('div', { 'class': 'cx-header-action' });
		self.feedback = E('div', { 'class': 'cx-feedback', 'aria-live': 'polite' });
		self.body = E('div', { 'class': 'cx-body' });
		self.root = E('section', { 'class': 'cx-app', 'aria-label': _('Codex workspace') }, [
			E('link', { rel: 'stylesheet', href: L.resource('view/codex-istore/workspace.css') + '?v=0.3.6' }),
			E('div', { 'class': 'cx-header' }, [
				E('div', { 'class': 'cx-brand' }, [mark(), E('div', {}, [
					E('h1', {}, [_('Codex workspace')])
				])]),
				E('div', { 'class': 'cx-header-tools' }, [self.headerHistory, self.badge, self.headerAction])
			]),
			self.body
		]);
		self.paint(data);

		self.watch(self.root);
		return self.root;
	},

	watch: function(root) {
		var self = this;
		var timeout, frame, observer, host;
		var stopped = false;

		function fit() {
			self.paintHistoryVisibility();
			if (!host) return;
			var top = root.getBoundingClientRect().top - host.getBoundingClientRect().top + host.scrollTop;
			var height = Math.max(0, host.clientHeight - top);
			root.style.setProperty('--cx-host-height', height + 'px');
			root.classList.toggle('cx-fit', height >= (root.clientWidth <= 420 ? 570 : 510));
		}

		function stop() {
			stopped = true;
			window.clearTimeout(timeout);
			if (frame != null) window.cancelAnimationFrame(frame);
			if (observer) observer.disconnect();
			window.removeEventListener('focus', refresh);
			window.removeEventListener('pageshow', refresh);
			document.removeEventListener('visibilitychange', refresh);
			if (self.root === root) self.images.forEach(function(image) { URL.revokeObjectURL(image.url); });
		}

		function watchSize() {
			if (!observer && typeof window.ResizeObserver === 'function') {
				host = root.closest('.le-luci-document');
				observer = new window.ResizeObserver(fit);
				observer.observe(root);
				if (host) observer.observe(host);
			}
			fit();
		}

		function refresh() {
			if (stopped) return;
			if (!root.isConnected) { stop(); return; }
			watchSize();
			if (!document.hidden) return self.refresh();
		}

		function tick() {
			return Promise.resolve(refresh()).finally(function() {
				if (!stopped) timeout = window.setTimeout(tick, 2000);
			});
		}

		// The desktop can load this view after LuCI has started with an empty polling queue.
		self.stopWatching = stop;
		window.addEventListener('focus', refresh);
		window.addEventListener('pageshow', refresh);
		document.addEventListener('visibilitychange', refresh);
		if (typeof window.requestAnimationFrame === 'function') frame = window.requestAnimationFrame(watchSize);
		timeout = window.setTimeout(tick, 2000);
	},

	refresh: function() {
		var self = this;
		if (self.refreshing) return self.refreshing;
		var requested = self.thread || '';
		var root = self.root;
		self.refreshing = callWorkspace(requested).then(function(data) {
			if (self.root === root && root.isConnected && (self.thread || '') === requested) self.paint(data);
		}).finally(function() { self.refreshing = null; });
		return self.refreshing;
	},

	refreshSelection: function() {
		var self = this;
		var root = self.root;
		// Start after the previous request finishes and LuCI has mounted the view.
		window.setTimeout(function() {
			Promise.resolve(self.refreshing).then(function() {
				if (self.root === root && root.isConnected) return self.refresh();
			});
		}, 0);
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
			dom.content(self.feedback, notice(errors[error.message] || errors.service, true));
		}).finally(function() {
			self.actionPending = false;
			if (control) control.disabled = false;
			return Promise.resolve(self.refreshing).then(function() { return self.refresh(); });
		});
	},

	paint: function(data) {
		var previous = this.state;
		// Keep drafts visible when the connection drops. The banner is cleared on recovery.
		if (data.error === 'service' && previous && !previous.error) {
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
		if (previous && previous.project !== data.project) this.references = new Map();
		var ready = !data.error && data.serverState === 'ready' && data.auth.state === 'connected';
		var current = data.current;
		var selection = this.thread;
		if (ready && this.submission && current && current.submission === this.submission.id)
			this.completeSubmission(this.submission);
		if (ready && this.thread === null && data.threads.length)
			this.thread = (current && current.thread) || data.threads[0].id;
		if (ready && this.follow && current && current.thread) {
			if (this.thread !== current.thread) this.thread = current.thread;
			if (!this.active()) this.follow = false;
		}
		if (ready && this.thread && !data.threads.some(function(thread) { return thread.id === this.thread; }, this) &&
			(!current || current.thread !== this.thread)) {
			this.thread = '';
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
			this.composer = null;
			if (!ready && this.headerHistory) dom.content(this.headerHistory, []);
			dom.content(this.headerAction, ready ? button(_('Sign out'), function(event) {
				if (window.confirm(_('Sign out of ChatGPT on this router?')))
					this.action('logout', [], null, event.currentTarget);
			}.bind(this), 'quiet') : []);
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
			summary = data.error ? errors[data.error] : _('This build requires iStoreOS 24.10 on x86_64.');
			content.push(button(_('Refresh'), function() { self.refresh(); }));
		} else if (!installed || data.serverState !== 'ready') {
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

	active: function() {
		var current = this.state.current;
		return current && (current.state === 'running' || current.state === 'stopping');
	},

	conversation: function() {
		var self = this;
		self.newButton = button(_('+ New conversation'), function() { self.chooseThread(''); }, 'secondary');
		self.compactNewButton = button(_('+ New conversation'), function() { self.chooseThread(''); }, 'quiet');
		self.threadRows = new Map();
		self.threadMenu = '';
		self.threadList = E('ul', { 'class': 'cx-threads' });
		self.historySidebar = E('aside', { id: 'cx-history', 'class': 'cx-sidebar', 'aria-label': _('Recent conversations') }, [
			self.newButton,
			E('h2', {}, [_('Recent conversations')]),
			self.threadList
		]);
		self.historyToggle = button(_('Show history'), function() { self.toggleHistory(); }, 'quiet');
		self.historyToggle.setAttribute('aria-controls', 'cx-history');
		dom.content(self.headerHistory, self.historyToggle);
		self.transcript = E('div', { 'class': 'cx-transcript', tabindex: '0', 'aria-label': _('Conversation messages') });
		self.workspacePath = E('code', { 'class': 'cx-path' });
		self.projectButton = button(_('Change directory'), function() { self.editProject(); }, 'quiet');
		self.threadTitle = E('h2');
		self.activity = E('div', { 'class': 'cx-activity', role: 'status' });
		self.inputPanel = E('div', { 'class': 'cx-user-input', hidden: '' });
		self.inputToken = '';
		self.inputSubmit = null;
		self.prompt = E('textarea', {
			id: 'cx-prompt', rows: '3', maxlength: '12000', enterkeyhint: 'send',
			placeholder: _('Describe a task for Codex…'),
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
			var images = Array.from(event.clipboardData ? event.clipboardData.files : []).filter(function(file) {
				return imageTypes.indexOf(file.type) >= 0;
			});
			if (!images.length || self.fileButton.disabled) return;
			if (!event.clipboardData.getData('text/plain')) event.preventDefault();
			self.addImages(images);
		});
		self.modelPicker = E('select', { id: 'cx-model' });
		self.modelPicker.addEventListener('change', function() {
			self.model = self.modelPicker.value;
			self.effort = '';
			self.paintModels();
		});
		self.effortPicker = E('select', { id: 'cx-effort' });
		self.effortPicker.addEventListener('change', function() { self.effort = self.effortPicker.value; });
		self.imagePicker = E('input', { type: 'file', accept: imageTypes.join(','), multiple: '', hidden: '' });
		self.imagePicker.addEventListener('change', function() {
			self.addImages(Array.from(self.imagePicker.files || []));
			self.imagePicker.value = '';
		});
		self.fileButton = button(_('Add image'), function() { self.imagePicker.click(); });
		self.imageList = E('ul', { 'class': 'cx-images', 'aria-label': _('Image attachments') });
		self.imageStatus = E('div', { 'class': 'cx-image-status', 'aria-live': 'polite' });
		self.imageHint = E('p', { 'class': 'cx-image-hint', role: 'status', hidden: '' }, [errors.image_model]);
		self.modePicker = E('select', { id: 'cx-mode' }, [
			E('option', { value: 'read' }, [_('Read only')]),
			E('option', { value: 'write' }, [_('Allow workspace edits')])
		]);
		self.modePicker.value = self.mode;
		self.modePicker.addEventListener('change', function() { self.mode = self.modePicker.value; });
		self.panel = E('div', { 'class': 'cx-command-panel', 'aria-label': _('Codex commands'), hidden: '' });
		self.planButton = button(_('Plan mode'), function() { self.runSlash('plan'); }, 'quiet');
		self.planButton.hidden = true;
		self.sendButton = button(_('Send'), function() { self.sendPrompt(); }, 'primary');
		self.stopButton = button(_('Stop task'), function(event) {
			if (self.state.current)
				self.action('stop', [self.state.current.thread, self.state.current.task || ''], null, event.currentTarget);
		});
		self.composer = E('div', { 'class': 'cx-compose' }, [
			self.feedback,
			self.activity,
				self.inputPanel,
			E('div', { 'class': 'cx-input' }, [
				self.prompt,
				self.panel,
				self.imagePicker,
				self.imageList,
				self.imageStatus,
				self.imageHint,
				E('div', { 'class': 'cx-turn-options' }, [
					E('div', {}, [E('label', { for: 'cx-model' }, [_('Model')]), self.modelPicker]),
					E('div', {}, [E('label', { for: 'cx-effort' }, [_('Reasoning level')]), self.effortPicker]),
					E('div', {}, [E('label', { for: 'cx-mode' }, [_('Access')]), self.modePicker])
				]),
				E('div', { 'class': 'cx-input-tools' }, [
					self.fileButton,
					self.planButton,
					button(_('/ Commands'), function() {
						if (self.panelMode === 'commands') self.closePanel();
						else self.showCommands('');
					}, 'quiet'),
					E('div', { 'class': 'cx-actions' }, [self.stopButton, self.sendButton])
				])
			])
		]);
		self.paintImages();

		self.workspace = E('div', { 'class': 'cx-workspace' }, [
			self.historySidebar,
			E('div', { 'class': 'cx-chat' }, [
				E('div', { 'class': 'cx-chat-header' }, [
					E('div', { 'class': 'cx-thread-heading' }, [self.threadTitle, self.compactNewButton]),
					E('div', { 'class': 'cx-directory' }, [self.workspacePath, self.projectButton])
				]),
				self.transcript,
				self.composer
			])
		]);
		self.paintHistoryVisibility();
		return self.workspace;
	},

	paintHistoryVisibility: function() {
		if (!this.composer || !this.workspace || !this.historySidebar) return;
		var width = this.root.clientWidth;
		var open = this.historyPreference === 'open' ||
			(this.historyPreference !== 'closed' && (!width || width > compactWidth));
		if (!open && !this.historySidebar.hidden && this.historySidebar.contains(document.activeElement))
			this.historyToggle.focus();
		this.historySidebar.hidden = !open;
		this.compactNewButton.hidden = open;
		this.historyToggle.setAttribute('aria-expanded', String(open));
		var label = open ? _('Hide history') : _('Show history');
		if (this.historyToggle.textContent !== label) this.historyToggle.textContent = label;
		this.workspace.classList.toggle('cx-history-hidden', !open);
	},

	toggleHistory: function() {
		this.historyPreference = this.historySidebar.hidden ? 'open' : 'closed';
		try { window.localStorage.setItem(historyPreferenceKey, this.historyPreference); } catch (error) {}
		this.setThreadMenu('');
		this.paintHistoryVisibility();
	},

	setThreadMenu: function(id) {
		this.threadMenu = id;
		this.threadRows.forEach(function(row, threadId) {
			var open = id === threadId;
			row.menu.setAttribute('aria-expanded', String(open));
			row.actions.hidden = !open;
		});
	},

	threadRow: function(thread, index) {
		var self = this;
		var id = thread.id;
		var title = thread.title || _('Untitled conversation');
		var select = button(title, function() { self.chooseThread(id); }, 'thread');
		select.title = title;
		if (id === self.thread) select.setAttribute('aria-current', 'true');
		var menu = button('…', function() { self.setThreadMenu(self.threadMenu === id ? '' : id); }, 'quiet');
		menu.setAttribute('aria-label', _('Actions for %s').replace('%s', function() { return title; }));
		menu.setAttribute('aria-controls', 'cx-thread-actions-' + index);
		var remove = button(_('Delete'), function() { self.threadCommand('delete', id); }, 'danger');
		var actions = E('div', { id: 'cx-thread-actions-' + index, 'class': 'cx-thread-actions' }, [remove]);
		var row = { select: select, menu: menu, remove: remove, actions: actions };
		['select', 'menu', 'remove'].forEach(function(control) { row[control].setAttribute('data-cx-action', control); });
		self.threadRows.set(id, row);
		var container = E('li', { 'class': 'cx-thread-row', 'data-cx-thread': id }, [select, menu, actions]);
		container.addEventListener('keydown', function(event) {
			if (event.key !== 'Escape' || self.threadMenu !== id) return;
			event.preventDefault();
			self.setThreadMenu('');
			menu.focus();
		});
		return container;
	},

	paintModels: function() {
		var models = this.state.models || [];
		var model = models.find(function(item) { return item.id === this.model; }, this) ||
			models.find(function(item) { return item.default; }) || models[0];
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

	chooseThread: function(id) {
		this.setThreadMenu('');
		this.thread = id;
		this.follow = false;
		this.state.turns = [];
		this.state.historyState = id ? 'loading' : '';
		this.paintConversation();
		this.refreshSelection();
		if (!id) this.prompt.focus();
	},

	closePanel: function() {
		if (!this.panel) return;
		this.panelMode = '';
		this.suggestionsKey = '';
		this.panel.hidden = true;
		dom.content(this.panel, []);
	},

	composerKeydown: function(event) {
		if (composing(event)) return;
		if (event.key === 'Escape') this.closePanel();
		if (event.key !== 'Enter' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
		event.preventDefault();
		if (!event.repeat) this.sendPrompt();
	},

	showPanel: function(mode, title, content) {
		var self = this;
		self.panelMode = mode;
		self.panel.hidden = false;
		dom.content(self.panel, [
			E('div', { 'class': 'cx-panel-heading' }, [
				E('strong', {}, [title]),
				button(_('Close'), function() { self.closePanel(); self.prompt.focus(); }, 'quiet')
			])
		].concat(content));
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
		if (self.active() || self.actionPending || self.offline) return;
		self.panelInput('project', slashCommands.project, _('Absolute path on the router'), self.state.project, function(value) {
			self.action('change_project', [value], function() { self.closePanel(); });
		}, _('This directory applies to future turns. Clear the path to return to the default workspace.'));
	},

	threadCommand: function(command, id, value, archivedTitle) {
		var self = this;
		if (self.active() || self.actionPending || self.offline || !id) return;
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
			if (self.threadMenu === id) {
				var row = self.threadRows.get(id);
				if (row && document.activeElement === row.remove) row.menu.focus();
				self.setThreadMenu('');
			}
			self.closePanel();
			if (result.thread) self.chooseThread(result.thread);
			else if ((command === 'delete' || command === 'archive') && self.thread === id) self.chooseThread('');
		});
	},

	showCommands: function(query) {
		var self = this;
		var builtins = Object.keys(slashCommands).filter(function(command) { return command.startsWith(query); });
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
		self.closePanel();
		if (needsThread) self.threadCommand(command, self.thread, value);
		else if (command === 'new') self.chooseThread('');
		else if (command === 'project') self.editProject();
		else if (command === 'model' || command === 'reasoning') self.openChoice(command);
		else if (command === 'plan') {
			self.plan = !self.plan;
			self.planButton.setAttribute('aria-pressed', String(self.plan));
			self.updateComposer();
			self.prompt.focus();
		}
		else if (command === 'status') self.showPanel('status', slashCommands.status, [
			E('p', {}, [self.state.project]),
			self.thread ? E('p', { 'class': 'cx-muted' }, [_('Conversation ID') + ' · ' + self.thread]) : null,
			E('p', { 'class': 'cx-muted' }, [_('Model') + ' · ' + (self.modelPicker.selectedOptions?.[0]?.textContent || _('Codex default'))]),
			E('p', { 'class': 'cx-muted' }, [_('Reasoning level') + ' · ' + (effortLabels[self.effort] || _('Automatic'))]),
			E('p', { 'class': 'cx-muted' }, [self.state.canWrite === false ? _('Read only') : _('Workspace edits available')])
		].filter(Boolean));
		else self.browseCatalog(command);
	},

	openChoice: function(command) {
		var self = this;
		var picker = command === 'model' ? self.modelPicker : self.effortPicker;
		var choices = Array.from(picker.options).filter(function(option) { return option.value; });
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
		if (self.sendButton.disabled) return;
		self.closePanel();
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
		}, function() { self.completeSubmission(submission); }, null, function() { return self.submission !== submission; });
	},

	completeSubmission: function(submission) {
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
		this.follow = !submission.thread && this.thread === submission.thread;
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

	turnContent: function(turn, openTrace) {
		var messages = turn.items.filter(function(item) { return item.text || item.images; }).map(function(item) {
			return { role: item.role, element: E('article', { 'class': 'cx-message cx-message-' + item.role }, [
				E('strong', {}, [item.role === 'agent' ? 'Codex' : _('You')]),
				item.images ? E('p', { 'class': 'cx-muted' }, [_('Image attachments') + ' · ' + item.images]) : null,
				item.role === 'agent'
					? E('div', { 'class': 'cx-message-text cx-markdown' }, [markdown.render(item.text || '')])
					: E('div', { 'class': 'cx-message-text' }, [item.text])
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
		self.workspacePath.textContent = (data.project || '') +
			(data.projectError ? ' · ' + _('Could not open the requested directory. Restored the previous workspace.') :
				data.projectFallback ? ' · ' + _('Saved directory unavailable. Using the default workspace.') :
				data.canWrite === false ? ' · ' + _('Read only') : '');
		self.threadTitle.textContent = selection && selection.title ? selection.title : _('New conversation');
		var threadKey = JSON.stringify([self.thread, data.threads]);
		if (threadKey !== self.threadKey) {
			self.threadKey = threadKey;
			var focused = document.activeElement;
			var sidebarFocused = self.threadList.contains(focused);
			var focusedThread = sidebarFocused ? focused.closest('.cx-thread-row')?.getAttribute('data-cx-thread') : null;
			var control = sidebarFocused ? focused.getAttribute('data-cx-action') : null;
			self.threadRows.clear();
			dom.content(self.threadList, data.threads.length ? data.threads.map(self.threadRow.bind(self)) :
				E('li', { 'class': 'cx-muted' }, [_('Your conversations will appear here.')]));
			self.setThreadMenu(self.threadRows.has(self.threadMenu) ? self.threadMenu : '');
			if (sidebarFocused) {
				var row = self.threadRows.get(focusedThread);
				var target = (control === 'remove' && self.threadMenu !== focusedThread ? row?.menu : row?.[control]) ||
					self.threadRows.get(self.thread)?.select || self.newButton;
				target.focus({ preventScroll: true });
			}
		}

		var current = data.current;
		var local = current && (current.thread === self.thread || (!self.thread && self.follow));
		var turns = data.turns.slice();
		if (local) turns.push({ id: current.id || current.task, items: current.items, trace: current.trace });
		var transcriptKey = JSON.stringify([self.thread, turns, data.historyState]);
		if (transcriptKey !== self.transcriptKey) {
			var activeElement = document.activeElement;
			var markdownControls = 'pre, .cx-markdown-table, .cx-markdown a';
			var focusedMarkdown = self.lastThread === self.thread && self.transcript.contains(activeElement)
				? Array.from(self.transcript.querySelectorAll(markdownControls)).indexOf(activeElement) : -1;
			var markdownScroll = focusedMarkdown >= 0 ? activeElement.scrollLeft : 0;
			var openTrace = new Set(Array.from(self.transcript.querySelectorAll('.cx-trace[open]')).map(function(element) {
				return element.getAttribute('data-cx-turn');
			}));
			var focusedTrace = activeElement?.closest('.cx-trace')?.getAttribute('data-cx-turn');
			var stick = self.lastThread !== self.thread ||
				self.transcript.scrollHeight - self.transcript.scrollTop - self.transcript.clientHeight < 64;
			self.transcriptKey = transcriptKey;
			self.lastThread = self.thread;
			var contents = turns.flatMap(function(turn) { return self.turnContent(turn, openTrace); });
			if (data.historyState === 'history') contents.unshift(notice(errors.history, true));
			if (!contents.length) {
				if (self.thread) contents.push(notice(data.historyState === 'loading' ? _('Loading conversation…') : _('No messages yet.')));
				else contents.push(E('div', { 'class': 'cx-empty' }, [
					E('h3', {}, [_('What are you working on?')]),
					E('p', {}, [_('Ask Codex to explore files, review code, or help with a change in this workspace.')]),
					E('div', { 'class': 'cx-examples' }, examples.map(function(example) {
						return button(example[0], function() {
							self.prompt.value = self.draft = example[1];
							self.updateComposer();
							self.prompt.focus();
						});
					}))
				]));
			}
			dom.content(self.transcript, contents);
			if (stick) self.transcript.scrollTop = self.transcript.scrollHeight;
			if (focusedMarkdown >= 0) {
				var control = self.transcript.querySelectorAll(markdownControls)[focusedMarkdown];
				if (control) control.scrollLeft = markdownScroll;
				(control || self.transcript).focus({ preventScroll: true });
			} else if (focusedTrace) {
				var details = Array.from(self.transcript.querySelectorAll('.cx-trace')).find(function(element) {
					return element.getAttribute('data-cx-turn') === focusedTrace;
				});
				if (details) details.querySelector('summary').focus({ preventScroll: true });
			}
		}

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
		this.projectButton.disabled = blocked;
		this.threadRows.forEach(function(row) { row.remove.disabled = blocked; });
		var readOnly = this.state.canWrite === false || this.plan;
		this.planButton.hidden = !this.plan;
		if (this.modePicker && this.modePicker.options) {
			this.modePicker.options[1].disabled = readOnly;
			if (readOnly) this.modePicker.value = this.mode = 'read';
		}
		this.sendButton.disabled = !!(active || this.actionPending || this.offline ||
			(this.imageUnsupported && hasImages) || (!hasImages && !this.prompt.value.trim()));
		this.fileButton.disabled = !!(this.actionPending || this.offline || this.images.length >= 3);
		this.modelPicker.disabled = this.actionPending || !(this.state.models || []).length;
		this.effortPicker.disabled = this.actionPending || !this.effort;
		this.imageHint.hidden = !(this.imageUnsupported && hasImages);
		this.stopButton.hidden = !active;
		this.stopButton.disabled = !!(this.actionPending || this.offline || (active && this.state.current.state === 'stopping'));
		if (this.inputSubmit) this.inputSubmit.disabled = this.stopButton.disabled;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
