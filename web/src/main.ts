import { createView } from './workspace';
import { hostPage } from './host';
import { E, _ } from './ui';
import './workspace.css';
import './tools.css';
import './automations.css';

const root = document.getElementById('workspace');
const fragment = location.hash;
if (fragment === '#host' || fragment === '#host-expired') history.replaceState(null, '', location.pathname);
if (fragment === '#host') hostPage(root);
else {
	const workspace = createView();
	workspace.load().then(status => {
		root.replaceChildren(workspace.render(status));
		if (fragment === '#host-expired') {
			const note = E('div', {class:'cx-notice cx-actions', role:'status'}, [
				_('Full host control ended. You are back in the regular workspace.'),
				E('button', {type:'button', class:'cx-button cx-quiet', click:() => note.remove()}, [_('Close')])
			]);
			workspace.root.prepend(note);
		}
	});
}
