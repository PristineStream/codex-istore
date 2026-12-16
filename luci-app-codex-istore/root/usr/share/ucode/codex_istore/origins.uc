// Device-local HTTPS origins. Never ship or derive this list from request headers.
import { lstat, readfile, open, rename, unlink } from 'fs';

const path = '/etc/codex-istore-origins';
const max_size = 4096;

function valid(origin) {
	if (type(origin) != 'string' || length(origin) > 267) return false;
	const parts = match(origin, /^https:\/\/([a-z0-9.-]+)(:([1-9][0-9]{0,4}))?$/);
	if (!parts || parts[0] !== origin || length(parts[1]) > 253) return false;
	if (parts[3] && (+parts[3] > 65535 || parts[3] == '443')) return false;
	for (let label in split(parts[1], '.'))
		if (!match(label, /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)) return false;
	return true;
}

function load_config() {
	const meta = lstat(path);
	if (!meta) return { lines: [], origins: [] };
	if (meta.type != 'file' || meta.uid != 0 || meta.nlink != 1 ||
		(meta.mode & 0o022) || meta.size > max_size) return null;
	const raw = readfile(path, max_size + 1);
	if (raw == null || length(raw) > max_size) return null;
	const lines = split(raw, '\n');
	if (lines[-1] === '') pop(lines);
	const origins = [];
	for (let line in lines) {
		const origin = lc(trim(line));
		if (valid(origin) && !(origin in origins)) push(origins, origin);
	}
	return { lines, origins };
}

export function trusted_origin(origin) {
	return origin in (load_config()?.origins ?? []);
};

export function list_origins() {
	const config = load_config();
	return config ? { origins: config.origins } : { error: 'storage' };
};

// rpcd serializes these synchronous edits. Publish only a complete, private file.
function save_config(data) {
	const id = trim(readfile('/proc/sys/kernel/random/uuid') ?? '');
	if (!match(id, /^[0-9a-f-]{36}$/)) return false;
	const tmp = path + '.' + id;
	const file = open(tmp, 'wx', 0o600);
	if (!file) return false;
	const written = (!length(data) || file.write(data) == length(data)) && file.flush();
	if (file.close() && written && rename(tmp, path)) return true;
	unlink(tmp);
	return false;
}

export function update_origin(operation, origin) {
	if (!(operation in ['add', 'remove']) || !valid(origin)) return { error: 'invalid' };
	const config = load_config();
	if (!config) return { error: 'storage' };
	if ((origin in config.origins) == (operation == 'add')) return { origins: config.origins };
	// Preserve unrelated manual entries, including comments and blank lines.
	let lines = config.lines;
	if (operation == 'add') push(lines, origin);
	else lines = filter(lines, line => lc(trim(line)) !== origin);
	const data = length(lines) ? join('\n', lines) + '\n' : '';
	if (length(data) > max_size) return { error: 'full' };
	if (!save_config(data)) return { error: 'storage' };
	return list_origins();
};
