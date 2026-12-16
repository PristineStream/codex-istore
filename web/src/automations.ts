import { E, _ } from './ui';
import type { WorkspaceView } from './types';

type Recurrence = 'hourly' | 'daily' | 'weekdays' | 'weekly';
type RunStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'interrupted' | 'timeout';

interface JobKey {
	id: string;
	revision: string;
}

interface Schedule {
	name: string;
	prompt: string;
	mode: 'read' | 'write';
	repeat: Recurrence;
	time: string;
	day: number;
}

interface Automation extends Schedule, JobKey {
	enabled: boolean;
	next: number;
	nextLabel: string;
}

interface Run {
	id: string;
	name: string;
	thread: string;
	state: RunStatus;
	when: string;
	read: boolean;
}

interface AutomationList {
	scope: string;
	now: string;
	jobs: Automation[];
	runs: Run[];
}

type Operation =
	| [command: 'list' | 'read_all']
	| [command: 'save', payload: Schedule & Partial<JobKey>]
	| [command: 'toggle' | 'run' | 'remove', payload: JobKey]
	| [command: 'open' | 'dismiss', payload: Pick<Run, 'id'>];

const repeatLabels: Record<Recurrence, string> = {
	hourly: _('Every hour, on the hour'), daily: _('Daily'), weekdays: _('Weekdays'), weekly: _('Weekly')
};
const days = [_('Sunday'), _('Monday'), _('Tuesday'), _('Wednesday'), _('Thursday'), _('Friday'), _('Saturday')];
const statuses: Record<RunStatus, string> = {
	running: _('Running'), waiting: _('Needs your input'), completed: _('Completed'), failed: _('Failed'),
	interrupted: _('Interrupted'), timeout: _('Timed out')
};
const errors: Record<string, string> = {
	automation_limit: _('This project already has 16 automations. Delete one to add another.'),
	automation_storage: _('Could not read or save schedules on the data drive.'),
	automation_changed: _('The schedule or account changed. Refresh before trying again.'),
	automation_account: _('Could not verify the active ChatGPT account. Check your sign-in.'),
	invalid: _('Check the name, instructions and schedule.'),
	signed_out: _('Sign in to ChatGPT to send a task.'),
	busy: _('Codex is already working on a task.'),
	project_readonly: _('This directory is read only for the Codex service account.'),
	project_changed: _('The working directory changed. Check the path before retrying.'),
	service: _('Could not reach the workspace service. Try refreshing.')
};

function row(className: string, children: Element[]) {
	return E('div', { 'class': 'cx-auto-' + className }, children);
}

function note(text: string) {
	return E('p', { 'class': 'cx-auto-note' }, [text]);
}

function select(labels: Record<string, string> | string[], selected: string | number) {
	const el = E('select', {}, Object.entries(labels).map(function([key, label]) {
		return E('option', { value: key }, [label]);
	}));
	el.value = String(selected);
	return el;
}

function bytes(value: string) {
	return new TextEncoder().encode(JSON.stringify(value)).length - 2;
}

export function open(view: WorkspaceView, kind: string): Promise<void> {
	return show(view, kind);
}

async function show(view: WorkspaceView, kind: string, initial?: AutomationList): Promise<void> {
	const project = view.state.project;
	let data: AutomationList;
	let busy = false, editing = false;
	const area = row('body', [note(_('Loading from Codex…'))]);
	const alert = E('p', { role: 'alert', 'class': 'cx-auto-error' });
	const root = row('root', [area, alert]);
	view.showPanel(kind, kind === 'inbox' ? _('Inbox') : _('Automations'), [root]);

	function action(label: string, icon: string, onClick: () => void, variant = 'quiet', iconOnly = false) {
		return E('button', {
			'class': 'cx-button cx-' + variant,
			type: 'button', title: label, 'aria-label': label,
			click: function() { if (!busy) onClick(); }
		}, iconOnly ? [view.icon(icon)] : [view.icon(icon), label]);
	}

	function reload() { request('list'); }

	async function request(...[command, payload]: Operation): Promise<void> {
		if (busy) return;
		busy = true;
		root.setAttribute('aria-busy', 'true');
		alert.textContent = '';
		try {
			const result: AutomationList | Pick<Run, 'thread'> =
				await view.automationCall(command, { scope: data?.scope, ...payload }, project);
			if (!root.isConnected) return;
			if (view.state.project !== project) throw new Error('project_changed');
			if ('thread' in result) {
				view.closePanel();
				view.chooseThread(result.thread);
				return;
			}
			if (command === 'run') return show(view, 'inbox', result);
			if (command === 'save' && kind === 'inbox') return show(view, 'automations', result);
			data = result;
			editing = false;
			render();
		} catch (error) {
			if (!root.isConnected) return;
			const code = error instanceof Error ? error.message : 'service';
			if (!data) area.replaceChildren(action(_('Retry'), 'refresh', reload));
			alert.textContent = command === 'open' && ['invalid', 'history', 'command'].includes(code)
				? _('This conversation is no longer available. It may have been archived or deleted.')
				: errors[code] || errors.service;
			alert.scrollIntoView({ block: 'nearest' });
		} finally {
			busy = false;
			root.setAttribute('aria-busy', 'false');
		}
	}

	function editor(job: Partial<Automation>) {
		editing = true;
		alert.textContent = '';
		const name = E('input', { type: 'text', value: job.name || '', maxlength: 180, placeholder: _('Automation name') });
		const prompt = E('textarea', { rows: 4, maxlength: 1536, placeholder: _('What should Codex do each time?') });
		prompt.value = job.prompt || '';
		const count = note('');
		function updateCount() { count.textContent = bytes(prompt.value) + ' / 1536 ' + _('bytes'); }
		prompt.addEventListener('input', updateCount);
		updateCount();
		const repeat = select(repeatLabels, job.repeat || 'daily');
		const day = select(days, job.day ?? 1);
		const time = E('input', { type: 'time', value: job.time || '09:00' });
		const write = E('input', { type: 'checkbox' });
		write.disabled = view.state.canWrite === false;
		write.checked = !write.disabled && job.mode === 'write';
		function field(text: string, control: HTMLElement) {
			return E('label', { 'class': 'cx-auto-field' }, [text, control]);
		}
		const weekday = field(_('Day'), day);
		const clock = field(_('Router time'), time);
		function updateSchedule() {
			weekday.hidden = repeat.value !== 'weekly';
			clock.hidden = repeat.value === 'hourly';
		}
		repeat.addEventListener('change', updateSchedule);
		updateSchedule();
		function save() {
			const invalidName = !name.value.trim() || bytes(name.value) > 180;
			const invalidPrompt = !prompt.value.trim() || bytes(prompt.value) > 1536;
			if (invalidName || invalidPrompt || (!clock.hidden && !time.value)) {
				alert.textContent = invalidName ? _('Enter a name up to 180 bytes long.') :
					invalidPrompt ? _('Enter instructions up to 1536 bytes long.') : _('Choose a time.');
				(invalidName ? name : invalidPrompt ? prompt : time).focus();
				return;
			}
			if (write.checked && !window.confirm(_('Allow this automation to edit the project without asking on every run?') + '\n\n' + project)) return;
			request('save', {
				id: job.id, revision: job.revision, name: name.value, prompt: prompt.value,
				mode: write.checked ? 'write' : 'read', repeat: repeat.value as Recurrence, time: time.value || '09:00', day: Number(day.value)
			});
		}
		area.replaceChildren(
			row('header', [E('strong', {}, [job.id ? _('Edit automation') : _('New automation')]), note(project)]),
			field(_('Name'), name), field(_('Instructions'), prompt), count,
			row('schedule', [field(_('Repeat'), repeat), weekday, clock]),
			E('label', { 'class': 'cx-auto-access' }, [write, _('Allow edits in this project')]),
			note(_('Only runs while this project and account are active on the router. Runs use ChatGPT quota and stop after 30 minutes. Slots delayed by over 10 minutes are skipped.')),
			row('buttons', [
				action(_('Cancel'), 'back', function() { editing = false; alert.textContent = ''; render(); }),
				action(_('Save'), 'check', save, 'primary')
			])
		);
		name.focus();
	}

	function jobRow(job: Automation) {
		const key = { id: job.id, revision: job.revision };
		let schedule = repeatLabels[job.repeat];
		if (job.repeat === 'weekly') schedule += ' · ' + days[job.day];
		if (job.repeat !== 'hourly') schedule += ' ' + job.time;
		const labels = [schedule, job.mode === 'write' ? _('Allow edits in this project') : _('Read only'),
			job.enabled ? _('Next run') + ' ' + job.nextLabel : _('Paused')];
		return row('entry', [
			row('text', [E('strong', {}, [job.name]), note(labels.join(' · '))]),
			row('buttons', [
				action(_('Run now'), 'play', function() {
					if (job.mode === 'read' || window.confirm(_('Run this automation with edit access now?') + '\n\n' + job.name))
						request('run', key);
				}, 'secondary'),
				action(job.enabled ? _('Pause') : _('Resume'), job.enabled ? 'pause' : 'clock', function() { request('toggle', key); }),
				action(_('Edit automation'), 'edit', function() { editor(job); }, 'quiet', true),
				action(_('Delete'), 'trash', function() {
					if (window.confirm(_('Delete this automation? Existing conversations are kept.') + '\n\n' + job.name)) request('remove', key);
				}, 'quiet', true)
			])
		]);
	}

	function runRow(run: Run) {
		const active = ['running', 'waiting'].includes(run.state);
		const actions: HTMLButtonElement[] = [];
		if (run.thread) actions.push(action(_('Open conversation'), 'right', function() { request('open', { id: run.id }); }));
		if (!active) actions.push(action(_('Remove from inbox'), 'x', function() { request('dismiss', { id: run.id }); }, 'quiet', true));
		return row('entry', [
			row('text', [
				E('strong', { 'class': run.read || active ? '' : 'cx-auto-unread' }, [run.name]),
				note((statuses[run.state] || run.state) + ' · ' + run.when)
			]),
			row('buttons', actions)
		]);
	}

	function render() {
		const inbox = kind === 'inbox';
		const controls: HTMLButtonElement[] = [];
		if (inbox && data.runs.some(function(run) { return !run.read && !['running', 'waiting'].includes(run.state); }))
			controls.push(action(_('Mark all as read'), 'check', function() { request('read_all'); }));
		if (!inbox) controls.push(action(_('New automation'), 'plus', function() { editor({}); }, 'primary'));
		controls.push(action(_('Refresh'), 'refresh', reload, 'quiet', true));
		const switcher = action(inbox ? _('Automations') : _('Inbox'), inbox ? 'clock' : 'inbox', function() {
			open(view, inbox ? 'automations' : 'inbox');
		});
		const rows = inbox ? data.runs.map(runRow) : data.jobs.map(jobRow);
		if (!rows.length) {
			rows.push(row('empty', [
				view.icon(inbox ? 'inbox' : 'clock'),
				E('strong', {}, [inbox ? _('No runs yet') : _('Schedule recurring work')]),
				note(inbox ? _('Results from the latest 24 runs appear here.') :
					_('Each run starts a new conversation, even when this page is closed.')),
				!inbox ? row('buttons', [
					action(_('Daily change summary'), 'git', function() {
						editor({ name: _('Daily change summary'), prompt: _('Summarize the last 24 hours of Git activity and flag changes worth reviewing.') });
					}, 'secondary'),
					action(_('Monday test review'), 'check', function() {
						editor({ name: _('Monday test review'), prompt: _('Review recent commits and identify the most important missing tests.'), repeat: 'weekly' });
					}, 'secondary')
				]) : action(_('New automation'), 'plus', function() { editor({}); }, 'primary')
			]));
		}
		area.replaceChildren(
			row('toolbar', [switcher, row('buttons', controls)]),
			row('header', [note(project), note(_('Router time') + ' · ' + data.now)]),
			row('list', rows)
		);
		if (inbox && data.runs.some(function(run) { return ['running', 'waiting'].includes(run.state); })) {
			const previous = data;
			window.setTimeout(function() {
				if (previous === data && root.isConnected && !editing && !document.hidden && !root.contains(document.activeElement)) reload();
			}, 12000);
		}
	}

	if (!initial) return request('list');
	data = initial;
	render();
}

