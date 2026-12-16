// Keep icon geometry local and independent of the LuCI theme.
var paths = {
	codex: 'M8 17H6a5 5 0 0 1-.6-9.96A7 7 0 0 1 18.72 9a4.5 4.5 0 0 1-.22 9H16M9 10l3 3-3 3m4 0h3',
	sidebar: 'M5 3.5h14A2.5 2.5 0 0 1 21.5 6v12a2.5 2.5 0 0 1-2.5 2.5H5A2.5 2.5 0 0 1 2.5 18V6A2.5 2.5 0 0 1 5 3.5ZM9 4v16',
	edit: 'M12 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-6M9 15l.7-3.6L18 3.1a2 2 0 0 1 2.9 2.9l-8.3 8.3Z',
	search: 'M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 5.5 5.5',
	folder: 'M3 7V5.8A1.8 1.8 0 0 1 4.8 4h4.7l2.7 3h7A1.8 1.8 0 0 1 21 8.8V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 9h18',
	file: 'M6 2h8l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm7 0v6h6m-11 5h7m-7 4h5',
	git: 'M6 4v11m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm0 0c0 7-9 3-10 7',
	diff: 'M3 6.5A2.5 2.5 0 0 1 5.5 4h13A2.5 2.5 0 0 1 21 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5ZM7 9h4M9 7v4m4 4h4',
	terminal: 'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm4 3 3 3-3 3m6 0h4',
	clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-9-5v5l3 2',
	inbox: 'M3 13l3-8h12l3 8v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 0h5l2 3h4l2-3h5',
	plugin: 'M10 3H5a2 2 0 0 0-2 2v5h1a2.5 2.5 0 0 1 0 5H3v4a2 2 0 0 0 2 2h5v-1a2.5 2.5 0 0 1 5 0v1h4a2 2 0 0 0 2-2v-5h-1a2.5 2.5 0 0 1 0-5h1V5a2 2 0 0 0-2-2h-4a2.5 2.5 0 0 1-5 0Z',
	settings: 'M10 2h4l.7 2.6 2 .9 2.4-1.2 2.1 3.6-2 1.9.2 2.2-.2 2.2 2 1.9-2.1 3.6-2.4-1.2-2 .9L14 22h-4l-.7-2.6-2-.9-2.4 1.2-2.1-3.6 2-1.9-.2-2.2.2-2.2-2-1.9 2.1-3.6 2.4 1.2 2-.9ZM15.4 12a3.4 3.4 0 1 0-6.8 0 3.4 3.4 0 1 0 6.8 0Z',
	pin: 'M15 3l6 6-3 1-4 5-.5 4L5 10.5 9 10l5-4Zm-6 12-6 6',
	copy: 'M11 8h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1',
	check: 'M4 12l5 5L20 6', plus: 'M12 4v16M4 12h16', x: 'M6 6l12 12M18 6 6 18',
	back: 'M15 6l-6 6 6 6', right: 'M9 6l6 6-6 6', down: 'M6 9l6 6 6-6', up: 'M6 15l6-6 6 6',
	refresh: 'M20 10a8 8 0 1 0 0 5m0-11v6h-6', send: 'M12 20V4m-7 7 7-7 7 7',
	trash: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15m-8 5v5m4-5v5', play: 'M6 3l14 9-14 9Z', pause: 'M8 5v14m8-14v14',
	code: 'M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16', more: 'M5 12h.1m6.9 0h.1m6.9 0h.1',
	download: 'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4', archive: 'M3 4h18v5H3ZM5 9v11h14V9m-9 4h4',
	plan: 'M3 6l2 2 3-4m3 2h10M3 13l2 2 3-4m3 2h10M4 20h17',
	shield: 'M12 2l8 3v6q0 7-8 11-8-4-8-11V5Zm-3 9 2 2 4-4',
	image: 'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 11 5-5 3 3 5-6 5 5M8 8h.5',
	command: 'M9 9H6a3 3 0 1 1 3-3v12a3 3 0 1 1-3-3h12a3 3 0 1 1-3 3V6a3 3 0 1 1 3 3Z',
	activity: 'M3 12h4l3-8 4 16 3-8h4', stop: 'M6 6h12v12H6Z',
	undo: 'M4 11h10a6 6 0 0 1 0 12M4 11l6-6m-6 6 6 6',
	spark: 'M10 4q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9Zm8-2v6m-3-3h6'
};

export function create(name: string) {
		var ns = 'http://www.w3.org/2000/svg';
		var svg = document.createElementNS(ns, 'svg');
		var path = document.createElementNS(ns, 'path');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('class', 'cx-icon');
		svg.setAttribute('aria-hidden', 'true');
		path.setAttribute('fill', name === 'stop' ? 'currentColor' : 'none');
		path.setAttribute('stroke', 'currentColor');
		path.setAttribute('stroke-width', name === 'more' ? '3.2' : '1.7');
		path.setAttribute('stroke-linecap', 'round');
		path.setAttribute('stroke-linejoin', 'round');
		path.setAttribute('d', paths[name] || paths.code);
		svg.appendChild(path);
		return svg;
	}
