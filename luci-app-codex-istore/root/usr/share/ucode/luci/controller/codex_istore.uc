// LuCI supplies http, ctx, dispatcher and ubus in the controller's request scope.
import { readfile } from 'fs';
import { trusted_origin } from 'codex_istore.origins';
import { entityencode } from 'html';
import * as socket from 'socket';

const gateway = '/var/run/codex-istore-web/api.sock';
const page = '/usr/share/codex-istore/index.html';
const methods = [
	'workspace', 'workspace_wait', 'setup', 'login', 'cancel_login', 'logout',
	'send', 'stop', 'answer', 'upload', 'change_project', 'thread_action',
	'catalog', 'plugin_action', 'desktop', 'project_tools', 'automation',
	'host_open', 'host_close'
];

function protect(nonce) {
	http.header('Cache-Control', 'no-store');
	http.header('Referrer-Policy', 'same-origin');
	http.header('X-Frame-Options', 'DENY');
	http.header('X-Content-Type-Options', 'nosniff');
	http.header('Cross-Origin-Resource-Policy', 'same-origin');
	http.header('Content-Security-Policy', sprintf("default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'nonce-%s'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'", nonce ?? 'disabled'));
}

function error(code, message, reason) {
	http.status(code, message);
	http.header('Content-Type', 'application/json; charset=UTF-8');
	http.write_json({ error: reason });
}

function valid_id(id) {
	return type(id) == 'string' && length(id) == 32 && match(id, /^[a-f0-9]{32}$/) &&
		id !== '00000000000000000000000000000000';
}

function authenticated() {
	return valid_id(ctx.authsession) &&
		type(ctx.authtoken) == 'string' && length(ctx.authtoken) > 0;
}

function allowed(method) {
	return ubus.call('session', 'access', {
		ubus_rpc_session: ctx.authsession,
		scope: 'ubus', object: 'luci.codex-istore',
		function: method
	})?.access === true;
}

// host_access is an ACL capability only. It is never a callable RPC method.
function host_allowed() {
	return ctx.authuser === 'root' && allowed('host_access');
}

// HTTPS offload is opt-in. Proxy headers cannot override Host or Origin.
function same_origin() {
	const host = lc(http.getenv('HTTP_HOST') ?? '');
	const origin = lc(http.getenv('HTTP_ORIGIN') ?? '');
	const scheme = http.getenv('HTTPS') in [ 'on', '1', 'true' ] ? 'https' : 'http';
	// uhttpd CGI only forwards selected headers. Always require the session CSRF token too.
	const marker = http.getenv('HTTP_X_CODEX_WORKSPACE');
	if (!length(host) || (marker != null && marker !== '1')) return false;
	if (origin === scheme + '://' + host) return true;
	return scheme == 'http' && origin === 'https://' + host && trusted_origin(origin);
}

function millis() {
	const now = clock(true);
	return now[0] * 1000 + int(now[1] / 1000000);
}

function ready(sock, event, deadline) {
	const remaining = deadline - millis();
	if (remaining <= 0) return false;
	const events = socket.poll(remaining, [sock, event]);
	return !!(events?.[0]?.[1] & event);
}

function exchange(sock, request) {
	const deadline = millis() + 30000;
	if (!sock.connect(socket.sockaddr(gateway))) return null;
	const line = sprintf('%J\n', request);
	let offset = 0;
	while (offset < length(line)) {
		if (!ready(sock, socket.POLLOUT, deadline)) return null;
		const count = sock.send(substr(line, offset), socket.MSG_NOSIGNAL);
		if (!count || count < 0) return null;
		offset += count;
	}

	let reply = '';
	while (ready(sock, socket.POLLIN, deadline)) {
		const chunk = sock.recv(16384);
		if (!length(chunk)) break;
		reply += chunk;
		if (length(reply) > 262144) return null;
		if (index(chunk, '\n') != -1) {
			if (type(json(reply)) != 'object') return null;
			return reply;
		}
	}
	return null;
}

function web() {
	const nonce = replace(readfile('/proc/sys/kernel/random/uuid') ?? '', /[^a-f0-9]/g, '');
	if (length(nonce) != 32) return error(503, 'Service Unavailable', 'service');
	protect(nonce);
	if (http.getenv('REQUEST_METHOD') != 'GET') {
		http.header('Allow', 'GET');
		return error(405, 'Method Not Allowed', 'invalid');
	}
	if (!authenticated()) return error(401, 'Unauthorized', 'access');
	if (!allowed('workspace')) return error(403, 'Forbidden', 'permission');
	let html = readfile(page, 65536);
	if (!html) return error(503, 'Service Unavailable', 'service');
	if (match(lc(dispatcher.lang ?? ''), /^en([-_]|$)/))
		html = replace(html, 'lang="zh-CN"', 'lang="en"');
	html = replace(html, '__STYLE_NONCE__', nonce);
	const token = entityencode(ctx.authtoken, true);
	const host = host_allowed() ? '\n<meta name="codex-host" content="1">' : '';
	html = replace(html, '<head>', '<head>\n<meta name="codex-csrf" content="' + token + '">' + host);
	http.header('Content-Type', 'text/html; charset=UTF-8');
	http.write(html);
}

function api() {
	protect();
	if (http.getenv('REQUEST_METHOD') != 'POST') {
		http.header('Allow', 'POST');
		return error(405, 'Method Not Allowed', 'invalid');
	}
	if (!authenticated()) return error(401, 'Unauthorized', 'access');
	if (!same_origin()) return error(403, 'Forbidden', 'origin');
	if (!match(lc(http.getenv('CONTENT_TYPE') ?? ''), /^application\/json([[:space:]]*;[[:space:]]*charset=utf-8)?$/))
		return error(415, 'Unsupported Media Type', 'invalid');
	if (+http.getenv('CONTENT_LENGTH') > 65536) return error(413, 'Content Too Large', 'invalid');

	let req;
	try {
		const raw = http.content();
		if (length(raw) > 65536) return error(413, 'Content Too Large', 'invalid');
		req = json(raw);
	}
	catch { return error(400, 'Bad Request', 'invalid'); }
	if (type(req) != 'object' || req.csrf !== ctx.authtoken)
		return error(403, 'Forbidden', 'csrf');
	const has_host = exists(req, 'host');
	if (length(keys(req)) != (has_host ? 4 : 3) || type(req.method) != 'string' ||
		!(req.method in methods) || type(req.params) != 'object')
		return error(400, 'Bad Request', 'invalid');
	for (let key, value in req.params)
		if (key in ['host', 'session', 'ubus_rpc_session', 'authsession', 'authuser', 'authtoken',
			'__proto__', 'constructor', 'prototype'] || type(value) != 'string')
			return error(400, 'Bad Request', 'invalid');

	const opening = req.method === 'host_open';
	if (opening && (has_host || length(keys(req.params)) != 2 || req.params.confirm !== 'root' ||
		type(req.params.expected) != 'string' || !length(req.params.expected) || length(req.params.expected) > 4096))
		return error(400, 'Bad Request', 'invalid');
	if (req.method === 'host_close' && (!has_host || length(keys(req.params)) != 0))
		return error(400, 'Bad Request', 'invalid');
	if (has_host && !valid_id(req.host)) return error(400, 'Bad Request', 'invalid');

	const grant = req.method in ['workspace_wait', 'host_open', 'host_close'] ? 'workspace' : req.method;
	if (!allowed(grant)) return error(403, 'Forbidden', 'permission');
	const envelope = { method: req.method, params: req.params, session: ctx.authsession };
	if (opening || has_host) {
		if (!host_allowed() || (grant != 'workspace' && !allowed('workspace')))
			return error(403, 'Forbidden', 'permission');
		envelope.host = opening ? 'open' : req.host;
	}

	const sock = socket.create(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_NONBLOCK);
	if (!sock) return error(503, 'Service Unavailable', 'service');
	let reply;
	try { reply = exchange(sock, envelope); }
	catch { reply = null; }
	sock.close();
	if (!reply) return error(502, 'Bad Gateway', 'service');
	http.header('Content-Type', 'application/json; charset=UTF-8');
	http.write(reply);
}

return { web, api };
