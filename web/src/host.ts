import { callWorkspace, canOpenHost, closeHost, openHost } from './api';
import { E, _ } from './ui';
import { createView } from './workspace';
import type { WorkspaceView } from './types';

const lifetime = _('The session ends after 90 seconds offline or 30 minutes without activity.');
const errors = {
	host_busy: _('Another full host session is active. Exit it first or wait for it to expire.'),
	host_unavailable: _('Could not start full host control. Check the Codex service and data drive, then retry.'),
	host_expired: _('Full host control expired. Confirm again to start a new session.'),
	project_changed: _('The working directory changed. Check the path before retrying.'),
	permission: _('Only the LuCI root account can enable full host control.'),
	origin: _('The request origin could not be verified. Check the remote domain and proxy settings.'),
	csrf: _('Your sign-in details have changed. Refresh the page and try again.'),
	access: _('Your LuCI session is unavailable. Sign in to iStoreOS again.')
};

// This page has no normal workspace instance. The fragment only selects the confirmation screen.
export function hostPage(root: HTMLElement) {
	let view: WorkspaceView;
	let ended = false;
	function dispose() {
		ended = true;
		closeHost();
		view?.stopWatching?.();
		root.replaceChildren();
	}
	function exit(expired = false) {
		if (ended) return;
		dispose();
		if (expired) history.replaceState(null, '', location.pathname + '#host-expired');
		location.reload();
	}
	window.addEventListener('pagehide', dispose, {once:true});
	window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

	const status = E('p', {class:'cx-warning', role:'status'});
	const start = E('button', {type:'button', class:'cx-button cx-host-start', click:enable}, [_('Enable as root')]);
	if (!canOpenHost()) {
		start.hidden = true;
		status.textContent = errors.permission;
	}
	root.replaceChildren(E('section', {class:'cx-app cx-onboarding'}, [
		E('div', {class:'cx-setup cx-setup-content'}, [
			E('h2', {}, [_('Full host control')]),
			E('p', {class:'cx-notice cx-warning'}, [
				_('Codex and the terminal will run as root from /. They can change system settings, networking and any files on this router. A mistake could interrupt access or cause data loss.')
			]),
			E('p', {}, [_('This tab uses a separate ChatGPT sign-in and history, saved on this router. Sign in with a device code the first time. Your regular project stays in its own tab.')]),
			E('p', {class:'cx-muted'}, [lifetime]),
			status,
			E('div', {class:'cx-actions'}, [
				E('button', {type:'button', class:'cx-button', click:() => exit()}, [_('Return to workspace')]), start
			])
		])
	]));

	async function enable() {
		if (start.disabled || ended || !canOpenHost()) return;
		start.disabled = true;
		status.textContent = _('Preparing the host session…');
		try {
			const snapshot = await callWorkspace('');
			if (ended) return;
			if (snapshot.error || !snapshot.project) throw new Error(snapshot.error || 'host_unavailable');
			await openHost(snapshot.project, exit);
		} catch (error) {
			status.textContent = errors[error.message] || errors.host_unavailable;
			start.disabled = false;
			return;
		}
		if (ended) return closeHost();
		view = createView(true);
		const title = _('Full host control') + ' · root';
		document.title = title;
		const bar = E('div', {class:'cx-host-bar'}, [
			E('div', {}, [E('strong', {}, [title]), E('small', {}, [lifetime])]),
			E('button', {type:'button', click:() => {
				if (view.hasUnsavedFile?.() && !window.confirm(_('Discard unsaved file changes?'))) return;
				exit();
			}}, [_('Exit host control')])
		]);
		const loading = E('p', {class:'cx-loading', role:'status'}, [_('Preparing the host session…')]);
		root.replaceChildren(E('div', {class:'cx-host'}, [bar, loading]));
		const snapshot = await view.load();
		if (!ended) loading.replaceWith(view.render(snapshot));
	}
}
