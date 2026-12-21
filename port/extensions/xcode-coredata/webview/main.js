// The page: toolbar, the two views and the messages from the extension.
(function () {
	const { h, state, send, vscode } = CD;
	const saved = vscode.getState() ?? {};
	state.view = saved.view === 'graph' ? 'graph' : 'table';
	if (saved.selected) state.selected = saved.selected;

	const els = {};
	let built = false;
	let frame = 0;

	CD.persist = () => vscode.setState({ view: state.view, selected: state.selected, graph: CD.graph.viewState() });

	CD.openEntity = name => {
		state.selected = { type: 'entity', id: name };
		setView('table');
		CD.table.reveal(name);
	};

	function setView(view) {
		state.view = view;
		els.tableButton.setAttribute('aria-pressed', String(view === 'table'));
		els.graphButton.setAttribute('aria-pressed', String(view === 'graph'));
		CD.table.show(view === 'table');
		CD.graph.show(view === 'graph');
		if (view === 'table') CD.table.update();
		CD.persist();
	}

	const command = (name, version) => send({ type: 'command', command: name, ...(version === undefined ? {} : { version }) });

	function build() {
		document.body.textContent = '';
		els.error = h('div', { class: 'error', role: 'alert', hidden: true });
		els.tableButton = h('button', { text: 'Table', 'aria-pressed': 'true', onclick: () => setView('table') });
		els.graphButton = h('button', { text: 'Graph', 'aria-pressed': 'false', onclick: () => setView('graph') });
		els.version = h('select', { 'aria-label': 'Model version', hidden: true });
		els.version.addEventListener('change', () => command('switchVersion', els.version.value));
		els.current = h('span', { class: 'badge', hidden: true, text: 'Current' });
		els.versionButtons = h('span', { class: 'group', hidden: true },
			h('button', { class: 'secondary', text: 'Add Version...', onclick: () => command('addVersion') }),
			h('button', { class: 'secondary', text: 'Set Current', onclick: () => command('setCurrentVersion') }),
			h('button', { class: 'secondary', text: 'Compare...', onclick: () => command('compareVersions') }));
		els.count = h('span', { class: 'count', 'aria-live': 'polite' });
		const toolbar = h('div', { class: 'toolbar', role: 'toolbar', 'aria-label': 'Core Data Model' },
			h('span', { class: 'group seg', role: 'group', 'aria-label': 'View' }, els.tableButton, els.graphButton),
			els.version, els.current, els.versionButtons,
			document.body.dataset.mac === 'true' ? h('button', { class: 'secondary', text: 'Validate', title: 'Compile the model with momc and show its messages', onclick: () => command('validate') }) : undefined,
			h('button', { class: 'secondary', text: 'Create Subclasses...', onclick: () => command('generateSubclasses') }),
			h('button', { class: 'secondary', text: 'Open as Text', onclick: () => send({ type: 'openText' }) }),
			els.count);
		els.main = h('div', { class: 'main' });
		document.body.append(toolbar, els.error, els.main);
		CD.table.build(els.main);
		CD.graph.build(els.main);
		CD.graph.restore(saved.graph);
		built = true;
		setView(state.view);
	}

	function render() {
		frame = 0;
		if (!built || !CD.loaded()) return;
		els.count.textContent = `${state.order.length} ${state.order.length === 1 ? 'entity' : 'entities'}`;
		if (state.view === 'table') CD.table.update();
		else CD.graph.update();
	}
	const schedule = () => {
		if (!frame) frame = requestAnimationFrame(render);
	};

	function showVersions() {
		const info = state.versions;
		if (!info) return;
		els.version.hidden = !info.versioned;
		els.versionButtons.hidden = !info.versioned;
		els.current.hidden = !info.versioned || info.current !== info.active;
		els.version.replaceChildren(...info.names.map(name => h('option', { value: name, text: `${name.replace(/\.xcdatamodel$/, '')}${name === info.current ? ' (Current)' : ''}` })));
		els.version.value = info.active;
	}

	window.addEventListener('message', event => {
		const message = event.data;
		if (!message || typeof message.type !== 'string') return;
		switch (message.type) {
			case 'init':
				state.schema = message.schema;
				state.meta = message.meta;
				state.order = message.order;
				state.entities = new Map();
				state.diagnostics = message.diagnostics ?? [];
				if (!built) build();
				els.error.hidden = true;
				els.main.hidden = false;
				break;
			case 'entities':
				for (const entity of message.entities) state.entities.set(entity.name, entity);
				break;
			case 'patch':
				for (const entity of message.entities) state.entities.set(entity.name, entity);
				for (const name of message.remove) state.entities.delete(name);
				state.meta = message.meta;
				if (message.order) state.order = message.order;
				break;
			case 'diagnostics':
				state.diagnostics = message.items;
				break;
			case 'versions':
				state.versions = message;
				if (built) showVersions();
				return;
			case 'error':
				if (!built) build();
				els.error.hidden = false;
				els.error.textContent = `${message.message}. The file was left as it is; fix it as text.`;
				els.main.hidden = true;
				return;
			default:
				return;
		}
		if (built && message.type !== 'init') els.main.hidden = false;
		showVersions();
		schedule();
	});
	vscode.postMessage({ type: 'ready' });
})();
