'use strict';
'require view';
'require rpc';

const listOrigins = rpc.declare({
	object: 'luci.codex-istore.origins', method: 'list', reject: true
});
const updateOrigins = rpc.declare({
	object: 'luci.codex-istore.origins', method: 'update', params: ['operation', 'origin'], reject: true
});

function normalizeOrigin(value) {
	const text = value.trim();
	// Restrict the input before URL parsing can silently drop credentials or rewrite paths.
	const match = /^https:\/\/([^\s\\\/:?#%@]+)(?::[0-9]{1,5})?(?:\/(?:cgi-bin\/luci\/admin\/services\/codex-istore\/web\/?)?)?$/i.exec(text);
	if (!match) return '';
	try {
		const url = new URL(text);
		const host = url.hostname;
		if (url.port === '0' || host.length > 253 || /^[\d.]+$/.test(host) && host !== match[1]) return '';
		if (host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return '';
		return url.origin;
	} catch (e) {
		return '';
	}
}

function originError(reason) {
	switch (reason) {
	case 'invalid': return _('Enter an HTTPS address or paste the full workspace link.');
	case 'storage': return _('Could not read or save the address list. Check router storage and file permissions.');
	case 'full': return _('The address list is full. Remove an unused address first.');
	default: return _('Remote settings are unavailable. Check LuCI administrator access and the installed plugin version.');
	}
}

function originEditor(origins) {
	const row = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap';
	const list = E('ul', { style: 'list-style:none;margin:0;padding:0' });
	const status = E('p', { role: 'status', style: 'margin:8px 0;overflow-wrap:anywhere' });
	const input = E('input', {
		id: 'cx-origin', type: 'url', placeholder: 'https://router.example.com', autocomplete: 'off',
		spellcheck: 'false', style: 'flex:1 1 220px;min-width:0;width:100%;box-sizing:border-box', input: preview
	});
	const add = E('button', {
		type: 'button', 'class': 'btn cbi-button cbi-button-positive',
		click: function() {
			const origin = normalizeOrigin(input.value);
			if (origin && !origins.includes(origin)) return update('add', origin);
		}
	}, [_('Add address')]);
	const labels = [E('label', { 'for': 'cx-origin' }, [_('HTTPS address')])];
	const current = normalizeOrigin(window.location.origin);
	if (current) labels.push(E('button', {
		type: 'button', 'class': 'btn cbi-button',
		click: function() { input.value = current; preview(); input.focus(); }
	}, [_('Use current address')]));
	const controls = E('fieldset', { style: 'border:0;padding:0;margin:0;min-width:0' }, [
		E('div', { style: row + ';justify-content:space-between;margin:12px 0 8px' }, labels),
		E('div', { style: row }, [input, add]), status, list
	]);

	function preview() {
		const origin = normalizeOrigin(input.value);
		add.disabled = !origin || origins.includes(origin);
		if (!origin) status.textContent = input.value.trim() ? originError('invalid') : '';
		else status.textContent = (add.disabled ? _('Already added') : _('Address to add')) + ' · ' + origin;
	}

	function renderList() {
		list.replaceChildren(...origins.map(origin => E('li', { style: row + ';padding:6px 0' }, [
			E('span', { style: 'flex:1;min-width:0;overflow-wrap:anywhere' }, [origin]),
			E('button', {
				type: 'button', 'class': 'btn cbi-button cbi-button-remove', 'aria-label': _('Remove') + ' ' + origin,
				click: function() {
					if (window.confirm(_('Remove this remote address?') + '\n\n' + origin)) return update('remove', origin);
				}
			}, [_('Remove')])
		])));
	}

	async function update(operation, origin) {
		if (controls.disabled) return;
		controls.disabled = true;
		status.textContent = _('Saving remote settings…');
		try {
			const result = await updateOrigins(operation, origin);
			if (!Array.isArray(result.origins)) {
				status.textContent = originError(result.error);
				return;
			}
			origins = result.origins;
			if (operation === 'add') input.value = '';
			renderList();
			preview();
			if (!input.value) status.textContent = operation === 'add'
				? _('Address added. Reload the workspace.') : _('Address removed.');
		} catch (e) {
			status.textContent = originError();
		} finally {
			controls.disabled = false;
		}
	}

	renderList();
	preview();
	return controls;
}

return view.extend({
	render: function() {
		// Listing remote addresses must never delay or block the launcher.
		const remote = E('div', {}, [_('Loading remote settings…')]);
		listOrigins().then(function(result) {
			if (Array.isArray(result.origins)) remote.replaceChildren(originEditor(result.origins));
			else remote.textContent = originError(result.error);
		}).catch(function() { remote.textContent = originError(); });
		return E('section', { style: 'max-width:540px;margin:4vh auto;padding:16px' }, [
			E('div', { style: 'display:flex;gap:12px;align-items:center;font-size:21px' }, [
				E('img', { src: L.resource('app-icons/codex-istore.png'), width: 42, height: 42, alt: '' }),
				E('strong', {}, [_('Codex workspace')])
			]),
			E('p', { style: 'margin:18px 0;line-height:1.7' }, [_('Open the workspace in a new tab to chat, edit project files and review changes.')]),
			E('a', {
				'class': 'btn cbi-button cbi-button-action important', target: '_blank', rel: 'noopener noreferrer',
				href: L.url('admin', 'services', 'codex-istore', 'web')
			}, [_('Open Codex workspace'), ' ↗']),
			E('p', { style: 'margin-top:14px;opacity:.8' }, [_('The workspace uses your iStoreOS sign-in.')]),
			E('h3', { style: 'margin:26px 0 8px' }, [_('Remote access')]),
			E('p', { style: 'line-height:1.7' }, [
				_('Add only addresses you control when an HTTPS proxy forwards to HTTP and preserves the Host header. This does not create a public mapping. LuCI sign-in is still required.')
			]),
			remote
		]);
	},
	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
