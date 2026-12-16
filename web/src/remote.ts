import { E, _ } from './ui';
import type { WorkspaceView } from './types';
import './remote.css';

interface Repository {
	repository: string;
	base: string;
	branch?: string;
	head?: string;
	ticket?: string;
}

interface Pull {
	number: number;
	title: string;
	author: string;
	head: string;
	base: string;
	draft: boolean;
}

type Responses = {
	remote_info: Repository;
	remote_list: { repository: string; pulls: Pull[]; more: boolean };
	remote_push: { pushed?: boolean; unchanged?: boolean };
	remote_create: { pull: Pull };
};

const errors: Record<string, string> = {
	remote_config: _('No GitHub repository is configured for this project. Ask an administrator to check /etc/codex-istore-github.json.'),
	remote_changed: _('The commit, destination or confirmation changed. Refresh and review the branch again.'),
	remote_access: _('GitHub denied access. Check the repository and token permissions on the router.'),
	remote_git: _('Use a complete local Git repository on a named branch with at least one commit.'),
	remote_diverged: _('The remote branch has changes this branch does not contain. Integrate them locally before pushing.'),
	remote_limit: _('The pack exceeds 12 MiB or the GitHub response is too large.'),
	remote_pr: _('GitHub rejected this pull request. Check the base branch, changes and existing requests.'),
	remote_rejected: _('Push rejected. Check branch protection and refresh the remote state.'),
	remote_network: _('Could not confirm the GitHub response. Check GitHub before trying again.'),
	remote_protocol: _('Unexpected response from GitHub. Check GitHub before trying again.'),
	remote_timeout: _('GitHub timed out. Check the remote state before trying again.'),
	remote_unpushed: _('Push this exact branch tip to GitHub before opening a pull request.'),
	writer_busy: _('Wait for the current operation to finish.'),
	busy: _('Wait for the current operation to finish.'),
	project_changed: _('The working directory changed. Check the path before retrying.'),
	project_readonly: _('Enable workspace edits to make changes.'),
	invalid: _('Check the base branch, title and description.'),
	access: _('Sign in again to use project tools.'),
	service: _('Could not confirm the operation. Refresh and check GitHub before trying again.')
};

function group(style: string, ...children: Node[]): HTMLDivElement {
	return E('div', { class: 'cx-remote-' + style }, children);
}

function note(text: string): HTMLParagraphElement {
	return E('p', { class: 'cx-remote-note' }, [text]);
}

function link(url: string, label: string): HTMLAnchorElement {
	return E('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, [label]);
}

export function openRemote(view: WorkspaceView, back: () => void) {
	const project = view.state.project;
	const header = group('header');
	const content = group('content');
	const message = E('p', { class: 'cx-remote-message', role: 'status' });
	const panel = E('fieldset', { class: 'cx-remote' }, [
		group('toolbar', button(_('Changes'), 'back', back), button(_('Refresh'), 'refresh', refresh)), header, message, content
	]);
	let info: Repository;
	view.showPanel('remote', _('GitHub'), [panel]);

	function button(label: string, icon: string, action: () => void | Promise<void>, primary = false) {
		return E('button', {
			type: 'button', class: 'cx-button ' + (primary ? 'cx-primary' : 'cx-quiet'),
			click: () => perform(action)
		}, [view.icon(icon), label]);
	}

	async function perform(action: () => void | Promise<void>) {
		if (panel.disabled) return;
		panel.disabled = true;
		message.classList.remove('cx-remote-error');
		message.textContent = _('Working…');
		try {
			await action();
			if (message.textContent === _('Working…')) message.textContent = '';
		} catch (error) {
			message.classList.add('cx-remote-error');
			message.textContent = errors[error instanceof Error ? error.message : 'service'] || errors.service;
			if (panel.isConnected) message.scrollIntoView({ block: 'nearest' });
		} finally {
			panel.disabled = false;
		}
	}

	async function rpc<K extends keyof Responses>(command: K, payload: Record<string, unknown> = {}): Promise<Responses[K]> {
		if (!panel.isConnected || view.state.project !== project) throw new Error('project_changed');
		const result = await view.toolsCall(command, payload, project);
		if (!panel.isConnected || view.state.project !== project) throw new Error('project_changed');
		return result;
	}

	async function refresh() {
		content.replaceChildren();
		header.replaceChildren(note(project));
		info = await rpc('remote_info');
		const destination = link('https://github.com/' + info.repository, info.repository);
		const local = info.head ? info.branch + ' · ' + info.head.slice(0, 10) : errors.remote_git;
		const actions = group('actions', button(_('Open pull requests'), 'inbox', () => list(1)));
		header.replaceChildren(note(project), destination, group('branch', view.icon('git'), E('code', {}, [local])), actions);
		if (!info.head) return;
		if (!info.ticket || view.mode !== 'write' || view.state.canWrite === false) {
			header.append(note(errors.project_readonly));
			return;
		}
		actions.append(
			button(_('New pull request'), 'plus', form),
			button(_('Push branch'), 'up', push, true)
		);
		header.append(note(_('Push publishes the commit and its history. Uncommitted changes stay local.')));
	}

	async function confirmation(question: string) {
		if (view.mode !== 'write') throw new Error('project_readonly');
		// Issue a new session-bound, single-use ticket for each confirmation.
		const target = await rpc('remote_info');
		if (!target.ticket || !target.head || target.branch !== info.branch ||
			target.head !== info.head || target.repository !== info.repository)
			throw new Error('remote_changed');
		const review = [question, '', project, 'github.com/' + target.repository, target.branch, target.head];
		if (!window.confirm(review.join('\n'))) return;
		return { confirm: true, ticket: target.ticket, branch: target.branch, head: target.head, repository: target.repository };
	}

	async function push() {
		const ticket = await confirmation(_('Push this commit and its history to the same branch on GitHub?'));
		if (!ticket) return;
		const result = await rpc('remote_push', ticket);
		message.textContent = result.unchanged ? _('Already up to date.') : _('Branch pushed to GitHub.');
	}

	function card(item: Pull) {
		const title = '#' + item.number + ' ' + item.title;
		const url = 'https://github.com/' + info.repository + '/pull/' + item.number;
		return group('pull', link(url, title), note([
			item.draft ? _('Draft') : '', item.author, item.head + ' → ' + item.base
		].filter(Boolean).join(' · ')));
	}

	async function list(page: number) {
		const result = await rpc('remote_list', { page, repository: info.repository });
		if (result.repository !== info.repository) throw new Error('remote_changed');
		const rows = result.pulls.map(card);
		const nav = group('actions');
		if (page > 1) nav.append(button(_('Previous'), 'back', () => list(page - 1)));
		if (result.more) nav.append(button(_('Next'), 'right', () => list(page + 1)));
		content.replaceChildren(...rows, nav);
		if (!rows.length) content.prepend(note(_('No open pull requests on this page.')));
	}

	function form() {
		const title = E('input', { type: 'text', maxlength: 256, required: '' });
		const base = E('input', { type: 'text', value: info.base, maxlength: 128, required: '', spellcheck: 'false' });
		const body = E('textarea', { rows: 5, maxlength: 10000 });
		const draft = E('input', { type: 'checkbox' });
		const label = (name: string, el: Element) => E('label', {}, [name, el]);
		async function submit() {
			if (!base.value.trim() || base.value.trim() === info.branch || !title.value.trim() ||
				new TextEncoder().encode(body.value).length > 10000) throw new Error('invalid');
			const fields = { base: base.value.trim(), title: title.value.trim(), body: body.value, draft: draft.checked };
			const ticket = await confirmation([
				fields.draft ? _('Publish this draft pull request?') : _('Publish this pull request?'),
				fields.title, info.branch + ' → ' + fields.base
			].join('\n'));
			if (!ticket) return;
			const result = await rpc('remote_create', { ...ticket, ...fields });
			message.textContent = _('Pull request created.');
			content.replaceChildren(card(result.pull));
		}
		content.replaceChildren(
			note(_('Push the branch first. Creating a pull request will not push any commits.')),
			label(_('Base branch'), base), label(_('Pull request title'), title), label(_('Description'), body),
			E('label', { class: 'cx-remote-draft' }, [draft, _('Create as draft')]),
			group('actions', button(_('Cancel'), 'x', () => content.replaceChildren()),
				button(_('Create pull request'), 'check', submit, true))
		);
		// The enclosing fieldset is disabled only until the action settles.
		window.requestAnimationFrame(() => title.focus());
	}

	void perform(refresh);
}

