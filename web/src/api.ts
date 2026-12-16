import type { Snapshot } from './types';

const fields = {
	host_open: ['expected', 'confirm'], host_close: [],
	workspace: ['thread'], workspace_wait: ['thread', 'revision'], setup: ['volume'], login: [], cancel_login: [], logout: [],
	send: ['thread', 'text', 'mode', 'model', 'effort', 'images', 'submission', 'expected', 'references', 'collaboration'],
	stop: ['thread', 'task'], answer: ['task', 'token', 'answers'], upload: ['upload', 'type', 'size', 'offset', 'data'],
	change_project: ['path'], thread_action: ['command', 'thread', 'value', 'expected'], catalog: ['kind'],
	plugin_action: ['command', 'key', 'expected'], desktop: ['command', 'payload', 'expected'],
	project_tools: ['command', 'payload', 'expected', 'mode'], automation: ['command', 'payload', 'expected']
};
type Method = keyof typeof fields;

// Each page owns one transport. A retired host page can never send normal requests again.
let session: { token: string; exit: (expired: boolean) => void };
let retired = false;
let opening = false;
const pending = new Set<AbortController>();

export function canOpenHost() {
	return document.querySelector<HTMLMetaElement>('meta[name="codex-host"]')?.content === '1';
}

export async function openHost(project: string, exit: (expired: boolean) => void) {
	if (!canOpenHost()) throw new Error('permission');
	if (!project || retired || opening || session || pending.size) throw new Error('host_unavailable');
	opening = true;
	try {
		const result = await invoke('host_open', [project, 'root']);
		if (result.error) throw new Error(result.error);
		if (typeof result.host !== 'string' || !/^[a-f0-9]{32}$/.test(result.host) || /^0+$/.test(result.host))
			throw new Error('host_unavailable');
		session = {token:result.host, exit};
	} finally {
		opening = false;
	}
}

export function closeHost() {
	if (!session) return;
	const token = session.token;
	session = undefined;
	retired = true;
	for (const controller of pending) controller.abort();
	post('host_close', {}, token, {keepalive:true}).catch(() => {});
}

function post(method: Method, params: Record<string,string>, host: string, options: RequestInit) {
	return fetch('/cgi-bin/luci/admin/services/codex-istore/api', {
		method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
		headers: { 'Content-Type': 'application/json', 'X-Codex-Workspace': '1' },
		body: JSON.stringify({ method, params, csrf: document.querySelector<HTMLMetaElement>('meta[name="codex-csrf"]')?.content, host }),
		...options
	});
}

export function isAccessError(reason?: string) {
	return ['access', 'origin', 'csrf', 'permission'].includes(reason);
}

export async function invoke(method: Method, values: string[], signal?: AbortSignal) {
	if (retired || (opening && method !== 'host_open')) throw new Error('host_expired');
	const current = session;
	const params = Object.fromEntries(fields[method].map((key, i) => [key, values[i]]));
	const cancel = new AbortController();
	pending.add(cancel);
	const abort = () => cancel.abort();
	signal?.addEventListener('abort', abort);
	const timer = window.setTimeout(abort, 30000);
	try {
		const response = await post(method, params, current?.token, {signal:cancel.signal});
		if (response.status === 401) throw new Error('access');
		if (response.status === 403) {
			// LuCI and remote gateways may return their own HTML sign-in page.
			let reason: string;
			try { reason = (await response.json())?.error; } catch {}
			throw new Error(isAccessError(reason) || reason === 'host_expired' ? reason : 'access');
		}
		if (!response.ok) throw new Error('service');
		const data = await response.json();
		if (retired) throw new Error('host_expired');
		if (!data || typeof data !== 'object') throw new Error('service');
		if (data.error === 'host_expired') throw new Error('host_expired');
		if (method === 'workspace_wait' || method === 'workspace') {
			if (current && data.auth && (data.hostMode !== true || data.project !== '/' || data.canWrite !== true))
				throw new Error('host_expired');
			if (!current && data.hostMode) throw new Error('service');
		}
		if (current && method === 'logout' && !data.error) {
			closeHost();
			current.exit(false);
		}
		return data;
	} catch (error) {
		if (current && current === session && (error.message === 'host_expired' || isAccessError(error.message))) {
			closeHost();
			current.exit(true);
		}
		throw error;
	} finally {
		pending.delete(cancel);
		window.clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
	}
}

export async function extension(method: 'desktop' | 'project_tools' | 'automation', command: string,
	payload: object = {}, expected: string, mode?: string) {
	const result = await invoke(method, [command, JSON.stringify(payload), expected, mode]);
	if (result.error) throw new Error(result.error);
	return result;
}

export async function callWorkspace(thread: string, revision = '', signal?: AbortSignal): Promise<Partial<Snapshot> & { unchanged?: boolean }> {
	try {
		const data = await invoke('workspace_wait', [thread, revision], signal);
		if (data.auth || data.error || data.unchanged) return data;
	} catch (error) {
		if (isAccessError(error.message) || error.message === 'host_expired') return { error: error.message };
	}
	return { error: 'service' };
}
