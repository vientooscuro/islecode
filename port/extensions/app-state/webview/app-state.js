'use strict';
// The App State page: the app picker, four tabs and their tables. Long lists (defaults, keychain items, files, table
// rows) draw only the rows in view from a pool. App data only ever goes in textContent or an input's value.
(function () {
	const core = self.AppStateCore;
	const host = acquireVsCodeApi();
	const ROW = 22;

	const element = (tag, className, text) => {
		const node = document.createElement(tag);
		if (className) node.className = className;
		if (text !== undefined) node.textContent = text;
		return node;
	};
	const button = (label, action, title) => {
		const node = element('button', 'action', label);
		node.type = 'button';
		node.dataset.action = action;
		if (title) node.title = title;
		return node;
	};
	const option = (value, label) => {
		const node = element('option', undefined, label);
		node.value = value;
		return node;
	};
	const send = message => host.postMessage(message);

	/** A list that draws only the rows in view: `render(node, item, index)` fills a pooled row. */
	class VirtualList {
		constructor(className, render, { onClick, onDoubleClick } = {}) {
			this.items = [];
			this.render = render;
			this.viewport = element('div', `viewport ${className}`);
			this.viewport.tabIndex = 0;
			this.spacer = element('div', 'spacer');
			this.viewport.append(this.spacer);
			this.pool = [];
			this.frame = 0;
			this.viewport.addEventListener('scroll', () => this.schedule());
			this.viewport.addEventListener('click', event => {
				const row = event.target.closest('.vrow');
				if (row && onClick) onClick(this.items[Number(row.dataset.index)], event, row);
			});
			this.viewport.addEventListener('dblclick', event => {
				const row = event.target.closest('.vrow');
				if (row && onDoubleClick) onDoubleClick(this.items[Number(row.dataset.index)], event);
			});
			new ResizeObserver(() => this.schedule()).observe(this.viewport);
		}

		setItems(items) {
			this.items = items;
			this.spacer.style.height = `${items.length * ROW}px`;
			this.schedule();
		}

		schedule() {
			if (this.frame) return;
			this.frame = requestAnimationFrame(() => {
				this.frame = 0;
				this.draw();
			});
		}

		draw() {
			const height = this.viewport.clientHeight || 400;
			const { start, end } = core.visibleRange(this.viewport.scrollTop, height, ROW, this.items.length);
			const count = end - start;
			while (this.pool.length < count) {
				const node = element('div', 'vrow');
				this.spacer.append(node);
				this.pool.push(node);
			}
			this.pool.forEach((node, slot) => {
				if (slot >= count) {
					node.hidden = true;
					return;
				}
				const index = start + slot;
				node.hidden = false;
				node.dataset.index = String(index);
				node.style.transform = `translateY(${index * ROW}px)`;
				this.render(node, this.items[index], index);
			});
		}
	}

	// The frame.
	const app = document.getElementById('app');
	const toolbar = element('div', 'toolbar');
	const deviceSelect = element('select', 'device');
	deviceSelect.setAttribute('aria-label', 'Simulator');
	const appSelect = element('select', 'app-select');
	appSelect.setAttribute('aria-label', 'App');
	const tabs = element('div', 'tabs');
	tabs.setAttribute('role', 'tablist');
	const TAB_NAMES = [['defaults', 'UserDefaults'], ['keychain', 'Keychain'], ['files', 'Files'], ['snapshots', 'Snapshots']];
	for (const [id, label] of TAB_NAMES) {
		const tab = button(label, 'tab', undefined);
		tab.dataset.tab = id;
		tab.setAttribute('role', 'tab');
		tabs.append(tab);
	}
	const busy = element('span', 'busy');
	toolbar.append(deviceSelect, appSelect, tabs, busy, button('Refresh', 'refresh', 'Read everything again'));
	const notice = element('div', 'notice');
	notice.hidden = true;
	const panes = {};
	for (const [id] of TAB_NAMES) {
		panes[id] = element('section', `pane pane-${id}`);
		panes[id].hidden = true;
	}
	const empty = element('div', 'empty', 'No simulator is booted.');
	app.append(toolbar, notice, empty, ...Object.values(panes));

	let tab = 'defaults';
	let selected;

	function setTab(id) {
		tab = id;
		for (const node of tabs.children) node.setAttribute('aria-selected', String(node.dataset.tab === id));
		for (const [name, pane] of Object.entries(panes)) pane.hidden = name !== id || !selected?.bundleId;
	}

	function showNotice(text) {
		notice.textContent = text ?? '';
		notice.hidden = !text;
	}

	// UserDefaults.
	const defaultsBar = element('div', 'bar');
	const domainSelect = element('select', 'domain');
	domainSelect.setAttribute('aria-label', 'Domain');
	const defaultsSearch = element('input', 'search');
	defaultsSearch.type = 'text';
	defaultsSearch.placeholder = 'Filter keys and values';
	defaultsSearch.setAttribute('aria-label', 'Filter keys and values');
	const defaultsStatus = element('span', 'status');
	defaultsBar.append(domainSelect, defaultsSearch, defaultsStatus, button('Add Key...', 'add-key'), button('Copy as JSON', 'copy-domain', 'Copy the whole domain as JSON'));
	const defaultsHead = element('div', 'thead defaults-row');
	for (const [column, label] of [['key', 'Key'], ['type', 'Type'], ['value', 'Value']]) {
		const head = button(label, 'sort');
		head.dataset.column = column;
		head.className = `th col-${column}`;
		defaultsHead.append(head);
	}
	const defaultsBody = element('div', 'split');
	const editor = element('div', 'editor');
	editor.hidden = true;
	const defaultsList = new VirtualList('defaults-list', renderDefault, {
		onClick: (row, event) => {
			if (event.target.closest('.twisty') && row.expandable) toggle(row);
			else select(row);
		},
		onDoubleClick: row => row.expandable && toggle(row),
	});
	defaultsBody.append(defaultsList.viewport, editor);
	panes.defaults.append(defaultsBar, defaultsHead, defaultsBody);

	const defaultsState = { domains: [], domain: undefined, entries: [], removed: [], sort: 'key', direction: 1, expanded: new Set(), selected: undefined, rows: [], error: undefined, path: undefined };

	function renderDefault(node, row) {
		node.className = `vrow defaults-row${row.mark ? ' ' + row.mark : ''}${row.id === defaultsState.selected ? ' selected' : ''}`;
		node.replaceChildren();
		const key = element('span', 'cell col-key');
		key.style.paddingLeft = `${4 + row.depth * 14}px`;
		const twisty = element('span', `twisty${row.expandable ? (row.expanded ? ' open' : ' closed') : ''}`);
		key.append(twisty, element('span', 'name', row.key));
		node.append(key, element('span', 'cell col-type', core.LABELS[row.value.t]), element('span', `cell col-value t-${row.value.t}`, core.preview(row.value)));
		node.title = row.mark === 'added' ? 'Added since the last read' : row.mark === 'changed' ? 'Changed since the last read' : '';
	}

	function drawDefaults() {
		const { entries, sort, direction, expanded } = defaultsState;
		defaultsState.rows = core.treeRows(entries, { query: defaultsSearch.value, sort, direction, expanded });
		defaultsList.setItems(defaultsState.rows);
		for (const head of defaultsHead.children) head.dataset.sorted = head.dataset.column === sort ? (direction > 0 ? 'asc' : 'desc') : '';
		const changed = entries.filter(entry => entry.mark).length;
		const parts = [`${entries.length} ${entries.length === 1 ? 'Key' : 'Keys'}`];
		if (changed) parts.push(`${changed} Changed`);
		if (defaultsState.removed.length) parts.push(`Removed: ${defaultsState.removed.join(', ')}`);
		defaultsStatus.textContent = defaultsState.error ? defaultsState.error : parts.join(' \u00b7 ');
		defaultsStatus.classList.toggle('error', !!defaultsState.error);
		const row = defaultsState.rows.find(item => item.id === defaultsState.selected);
		if (row) showEditor(row, false);
		else editor.hidden = true;
	}

	function toggle(row) {
		if (defaultsState.expanded.has(row.id)) defaultsState.expanded.delete(row.id);
		else defaultsState.expanded.add(row.id);
		drawDefaults();
	}

	function select(row) {
		defaultsState.selected = row.id;
		showEditor(row, true);
		defaultsList.draw();
	}

	let editing;
	function showEditor(row, reset) {
		editor.hidden = false;
		const same = editing && editing.id === row.id && core.same(editing.value, row.value);
		if (!reset && same) return;
		// A value that changed under an edit in progress keeps the edit; Revert takes the new value.
		if (!reset && editing && editing.id === row.id && editing.dirty) {
			editing.stale = true;
			editor.querySelector('.stale').hidden = false;
			return;
		}
		editing = { id: row.id, path: row.path, value: row.value, type: row.value.t, dirty: false };
		editor.replaceChildren();
		const readOnly = row.path[0].startsWith('-');
		const title = element('div', 'editor-title');
		title.append(element('span', 'path', row.path.map((step, index) => (typeof step === 'number' ? `[${step}]` : index ? `.${step}` : step)).join('')));
		const typeSelect = element('select', 'type');
		typeSelect.setAttribute('aria-label', 'Type');
		for (const type of core.TYPES) typeSelect.append(option(type, core.LABELS[type]));
		typeSelect.value = row.value.t;
		const field = core.SCALARS.has(row.value.t) && row.value.t !== 'string' ? element('input', 'value') : element('textarea', 'value');
		if (field.tagName === 'INPUT') field.type = 'text';
		field.spellcheck = false;
		field.value = core.editText(row.value);
		field.setAttribute('aria-label', 'Value');
		const error = element('div', 'field-error');
		const stale = element('div', 'stale', 'The app changed this value. Revert shows the new value.');
		stale.hidden = true;
		const actions = element('div', 'editor-actions');
		const save = button('Save', 'save-value', 'Write the value through cfprefsd');
		actions.append(save, button('Revert', 'revert-value'), button('Copy as JSON', 'copy-value'), button(row.depth ? 'Remove' : 'Delete Key...', 'delete-value'));
		const help = element('div', 'help', helpText(row.value.t));
		editor.append(title, typeSelect, field, error, stale, actions, help);
		if (readOnly) {
			for (const control of [typeSelect, field, save, editor.querySelector('[data-action="delete-value"]')]) control.disabled = true;
			error.textContent = 'defaults cannot write a key that starts with "-".';
		}
		const check = () => {
			editing.dirty = true;
			const parsed = parse(typeSelect.value, field.value);
			error.textContent = parsed.error ?? '';
			save.disabled = !!parsed.error;
		};
		field.addEventListener('input', check);
		typeSelect.addEventListener('change', () => {
			const type = typeSelect.value;
			const from = editing.type;
			editing.type = type;
			if ((type === 'array' || type === 'dict') && !(from === 'array' || from === 'dict')) field.value = type === 'array' ? '[]' : '{}';
			check();
		});
	}

	const helpText = type => ({
		data: 'Hexadecimal bytes, such as deadbeef.',
		date: 'ISO 8601, such as 2026-01-31T12:00:00Z.',
		bool: 'true or false.',
		array: 'JSON. A date is {"$date": "..."}, data {"$data": "base64"}, a real without a fraction {"$real": 2}.',
		dict: 'JSON. A date is {"$date": "..."}, data {"$data": "base64"}, a real without a fraction {"$real": 2}.',
	})[type] ?? '';

	function parse(type, text) {
		if (type === 'array' || type === 'dict') {
			const parsed = core.parseEditText(text);
			if (parsed.value && parsed.value.t !== type) return { error: `The JSON is not ${type === 'array' ? 'an array' : 'an object'}` };
			return parsed;
		}
		return core.parseScalar(type, text);
	}

	let requests = 0;
	editor.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (!action || !editing) return;
		const field = editor.querySelector('.value');
		const type = editor.querySelector('.type').value;
		if (action === 'save-value') {
			const parsed = parse(type, field.value);
			if (parsed.error) return;
			send({ type: 'write', id: ++requests, domain: defaultsState.domain, path: editing.path, value: parsed.value });
			editing.dirty = false;
		} else if (action === 'revert-value') {
			const row = defaultsState.rows.find(item => item.id === editing.id);
			if (row) showEditor(row, true);
		} else if (action === 'copy-value') {
			send({ type: 'copy', text: JSON.stringify(core.toPlain(editing.value), null, 2) });
		} else if (action === 'delete-value') {
			send({ type: 'deleteKey', id: ++requests, domain: defaultsState.domain, path: editing.path });
		}
	});

	const keyDialog = element('div', 'add-key');
	keyDialog.hidden = true;
	const newKey = element('input', 'new-key');
	newKey.type = 'text';
	newKey.placeholder = 'Key';
	newKey.setAttribute('aria-label', 'New key');
	const newType = element('select', 'new-type');
	newType.setAttribute('aria-label', 'New key type');
	for (const type of core.TYPES) newType.append(option(type, core.LABELS[type]));
	const newValue = element('input', 'new-value');
	newValue.type = 'text';
	newValue.placeholder = 'Value';
	newValue.setAttribute('aria-label', 'New value');
	const newError = element('span', 'field-error');
	keyDialog.append(newKey, newType, newValue, button('Add', 'add-confirm'), button('Cancel', 'add-cancel'), newError);
	panes.defaults.insertBefore(keyDialog, defaultsHead);
	keyDialog.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (action === 'add-cancel') keyDialog.hidden = true;
		if (action !== 'add-confirm') return;
		const key = newKey.value;
		if (!key) return void (newError.textContent = 'A key cannot be empty');
		if (key.startsWith('-')) return void (newError.textContent = 'defaults cannot write a key that starts with "-"');
		const parsed = parse(newType.value, newValue.value || (newType.value === 'array' ? '[]' : newType.value === 'dict' ? '{}' : newValue.value));
		if (parsed.error) return void (newError.textContent = parsed.error);
		newError.textContent = '';
		send({ type: 'addKey', id: ++requests, domain: defaultsState.domain, path: [key], value: parsed.value });
	});

	defaultsBar.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (action === 'add-key') {
			keyDialog.hidden = false;
			newKey.focus();
		} else if (action === 'copy-domain') {
			const object = Object.create(null);
			for (const entry of defaultsState.entries) object[entry.key] = core.toPlain(entry.value);
			send({ type: 'copy', text: JSON.stringify(object, null, 2) });
		}
	});
	defaultsHead.addEventListener('click', event => {
		const column = event.target.closest('[data-column]')?.dataset.column;
		if (!column) return;
		defaultsState.direction = defaultsState.sort === column ? -defaultsState.direction : 1;
		defaultsState.sort = column;
		drawDefaults();
	});
	let searchTimer;
	defaultsSearch.addEventListener('input', () => {
		clearTimeout(searchTimer);
		searchTimer = setTimeout(drawDefaults, 120);
	});
	domainSelect.addEventListener('change', () => {
		defaultsState.selected = undefined;
		defaultsState.expanded.clear();
		send({ type: 'domain', id: domainSelect.value });
	});

	function onDefaults(message) {
		if (message.domain !== defaultsState.domain) {
			defaultsState.selected = undefined;
			defaultsState.expanded.clear();
			editing = undefined;
		}
		defaultsState.domains = message.domains ?? [];
		defaultsState.domain = message.domain;
		defaultsState.entries = message.entries ?? [];
		defaultsState.removed = message.removed ?? [];
		defaultsState.error = message.error;
		domainSelect.replaceChildren(...defaultsState.domains.map(domain => option(domain.id, domain.label)));
		if (message.domain) domainSelect.value = message.domain;
		domainSelect.title = message.path ?? '';
		drawDefaults();
	}

	// Keychain.
	const keychainNotes = element('div', 'notes');
	const keychainBar = element('div', 'bar');
	const keychainSearch = element('input', 'search');
	keychainSearch.type = 'text';
	keychainSearch.placeholder = 'Filter items';
	keychainSearch.setAttribute('aria-label', 'Filter items');
	const names = element('input', 'names');
	names.type = 'text';
	names.placeholder = 'Known names, comma separated';
	names.title = 'Services, accounts or servers the app uses: an item whose hash matches one shows it';
	names.setAttribute('aria-label', 'Known names');
	const keychainStatus = element('span', 'status');
	keychainBar.append(keychainSearch, names, button('Match Names', 'match-names'), keychainStatus);
	const KEYCHAIN_COLUMNS = [['kind', 'Kind'], ['service', 'Service or Server'], ['account', 'Account'], ['accessGroup', 'Access Group'], ['protection', 'Accessible'], ['created', 'Created'], ['modified', 'Modified'], ['value', 'Value']];
	const keychainHead = element('div', 'thead keychain-row');
	for (const [column, label] of KEYCHAIN_COLUMNS) {
		const head = button(label, 'sort');
		head.dataset.column = column;
		head.className = `th col-${column}`;
		keychainHead.append(head);
	}
	const keychainList = new VirtualList('keychain-list', renderKeychain);
	panes.keychain.append(keychainNotes, keychainBar, keychainHead, keychainList.viewport);
	const keychainState = { items: [], sort: 'created', direction: -1 };

	const attributeText = value => (value.text !== undefined ? (value.text === '' ? '(empty)' : value.text) : `SHA-1 ${value.hash.slice(0, 12)}\u2026`);

	function renderKeychain(node, item) {
		node.className = 'vrow keychain-row';
		node.replaceChildren();
		const cell = (column, text, extra = '') => {
			const span = element('span', `cell col-${column}${extra}`, text);
			span.title = text;
			return span;
		};
		const service = cell('service', attributeText(item.service), item.service.hash && !item.service.matched ? ' hashed' : '');
		if (item.service.hash) service.title = `SHA-1 ${item.service.hash}${item.service.matched ? ` = "${item.service.text}"` : ''}`;
		const account = cell('account', attributeText(item.account), item.account.hash && !item.account.matched ? ' hashed' : '');
		if (item.account.hash) account.title = `SHA-1 ${item.account.hash}${item.account.matched ? ` = "${item.account.text}"` : ''}`;
		node.append(
			cell('kind', item.kind), service, account, cell('accessGroup', item.accessGroup), cell('protection', item.protection),
			cell('created', core.formatTime(item.created)), cell('modified', core.formatTime(item.modified)),
			cell('value', item.encrypted ? `Encrypted (${item.size} bytes)` : `${item.size} bytes`, ' muted'),
		);
	}

	function drawKeychain() {
		const rows = keychainState.items.map(item => ({ ...item, serviceText: attributeText(item.service), accountText: attributeText(item.account) }));
		const filtered = core.filterTable(rows, ['kind', 'serviceText', 'accountText', 'accessGroup', 'protection'], keychainSearch.value);
		const column = { service: 'serviceText', account: 'accountText', value: 'size' }[keychainState.sort] ?? keychainState.sort;
		keychainList.setItems(core.sortTable(filtered, column, keychainState.direction));
		for (const head of keychainHead.children) head.dataset.sorted = head.dataset.column === keychainState.sort ? (keychainState.direction > 0 ? 'asc' : 'desc') : '';
		keychainStatus.textContent = `${filtered.length} of ${rows.length} ${rows.length === 1 ? 'Item' : 'Items'}`;
	}

	function onKeychain(message) {
		keychainNotes.replaceChildren();
		const note = (text, className = '') => keychainNotes.append(element('p', `note ${className}`, text));
		if (message.status !== 'ok') {
			note(message.message, 'warning');
			keychainState.items = [];
		} else {
			keychainState.items = message.items ?? [];
			if (message.encrypted) note(message.note);
			note(message.readOnly, 'muted');
			if (message.groups?.length) note(`Access groups: ${message.groups.join(', ')}`, 'muted');
		}
		if (document.activeElement !== names) names.value = (message.names ?? []).join(', ');
		drawKeychain();
	}

	keychainBar.addEventListener('click', event => {
		if (event.target.closest('[data-action]')?.dataset.action !== 'match-names') return;
		send({ type: 'keychainNames', names: names.value.split(',').map(name => name.trim()).filter(Boolean) });
	});
	keychainHead.addEventListener('click', event => {
		const column = event.target.closest('[data-column]')?.dataset.column;
		if (!column) return;
		keychainState.direction = keychainState.sort === column ? -keychainState.direction : 1;
		keychainState.sort = column;
		drawKeychain();
	});
	keychainSearch.addEventListener('input', drawKeychain);

	// Files.
	const filesBar = element('div', 'bar');
	const fileActions = element('span', 'file-actions');
	const fileStatus = element('span', 'status');
	filesBar.append(fileActions, fileStatus);
	const filesHead = element('div', 'thead file-row');
	for (const [column, label] of [['name', 'Name'], ['size', 'Size'], ['mtime', 'Modified']]) filesHead.append(element('span', `th col-${column}`, label));
	const filesSplit = element('div', 'split files-split');
	const filesLeft = element('div', 'files-left');
	const fileList = new VirtualList('file-list', renderFile, {
		onClick: (row, event) => {
			if (event.target.closest('.twisty') && row.kind === 'dir') toggleFolder(row);
			else selectFile(row);
		},
		onDoubleClick: row => {
			if (row.kind === 'dir') toggleFolder(row);
			else if (row.store) send({ type: 'openStore', path: row.path });
			else if (row.kind === 'file') send({ type: 'open', path: row.path });
		},
	});
	filesLeft.append(filesHead, fileList.viewport);
	const store = element('div', 'store');
	store.hidden = true;
	filesSplit.append(filesLeft, store);
	panes.files.append(filesBar, filesSplit);
	const filesState = { roots: [], listings: {}, expanded: new Set(), selected: undefined, rows: [], realmStudio: false };

	function renderFile(node, row) {
		node.className = `vrow file-row kind-${row.kind}${row.path === filesState.selected ? ' selected' : ''}${row.system ? ' muted' : ''}`;
		node.replaceChildren();
		const name = element('span', 'cell col-name');
		name.style.paddingLeft = `${4 + row.depth * 14}px`;
		name.append(element('span', `twisty${row.kind === 'dir' ? (row.expanded ? ' open' : ' closed') : ''}`), element('span', 'name', row.name));
		if (row.store) name.append(element('span', 'badge', 'SQLite'));
		if (row.realm) name.append(element('span', 'badge', 'Realm'));
		if (row.detail) name.append(element('span', 'badge muted', row.detail));
		name.title = row.path ?? '';
		node.append(name, element('span', 'cell col-size', core.formatBytes(row.size)), element('span', 'cell col-mtime', core.formatTime(row.mtime)));
	}

	function drawFiles() {
		filesState.rows = core.fileRows(filesState.roots, filesState.listings, filesState.expanded);
		fileList.setItems(filesState.rows);
		drawFileActions();
	}

	function drawFileActions() {
		const row = filesState.rows.find(item => item.path === filesState.selected);
		fileActions.replaceChildren();
		fileStatus.textContent = row ? row.path : 'Select a file or folder';
		if (!row || row.kind === 'loading' || row.kind === 'more') return;
		if (row.kind === 'file') fileActions.append(button('Open', 'file-open'));
		if (row.store) fileActions.append(button('Browse Tables', 'file-browse', 'Read the store\u2019s tables, read-only'));
		if (row.realm && filesState.realmStudio) fileActions.append(button('Open in Realm Studio', 'file-realm'));
		fileActions.append(button('Reveal in Finder', 'file-reveal'), button('Copy Path', 'file-copy'));
		if (!row.root && !row.system) fileActions.append(button('Move to Trash...', 'file-delete'));
	}

	function toggleFolder(row) {
		if (filesState.expanded.has(row.path)) {
			filesState.expanded.delete(row.path);
			delete filesState.listings[row.path];
			send({ type: 'collapse', path: row.path });
		} else {
			filesState.expanded.add(row.path);
			send({ type: 'expand', path: row.path });
		}
		drawFiles();
	}

	function selectFile(row) {
		if (!row.path || row.kind === 'loading' || row.kind === 'more') return;
		filesState.selected = row.path;
		fileList.draw();
		drawFileActions();
	}

	fileActions.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		const path = filesState.selected;
		if (!action || !path) return;
		const type = { 'file-open': 'open', 'file-browse': 'openStore', 'file-realm': 'openRealm', 'file-reveal': 'reveal', 'file-copy': 'copyPath', 'file-delete': 'delete' }[action];
		if (type) send({ type, path });
	});

	function onFiles(message) {
		filesState.roots = message.roots ?? [];
		filesState.listings = message.listings ?? {};
		filesState.expanded = new Set(message.expanded ?? []);
		filesState.realmStudio = !!message.realmStudio;
		drawFiles();
	}

	function onListing(message) {
		if (message.listing) {
			filesState.listings[message.path] = message.listing;
		} else {
			delete filesState.listings[message.path];
			filesState.expanded.delete(message.path);
		}
		drawFiles();
	}

	// The SQLite browser.
	const storeHead = element('div', 'store-head');
	const storeTitle = element('span', 'store-title');
	storeHead.append(storeTitle, button('Reload', 'store-reload', 'Read the store again'), button('Close', 'store-close'));
	const storeBody = element('div', 'store-body');
	const tableList = element('div', 'table-list');
	tableList.setAttribute('role', 'listbox');
	const grid = element('div', 'grid-pane');
	const gridBar = element('div', 'bar');
	const gridFilter = element('input', 'search');
	gridFilter.type = 'text';
	gridFilter.placeholder = 'Filter rows';
	gridFilter.setAttribute('aria-label', 'Filter rows');
	const gridColumn = element('select', 'grid-column');
	gridColumn.setAttribute('aria-label', 'Filter column');
	const gridStatus = element('span', 'status');
	gridBar.append(gridFilter, gridColumn, button('Previous', 'page-prev'), button('Next', 'page-next'), gridStatus);
	const gridTable = element('div', 'grid');
	grid.append(gridBar, gridTable);
	storeBody.append(tableList, grid);
	store.append(storeHead, storeBody);
	const storeState = { path: undefined, tables: [], table: undefined, offset: 0, limit: 200, count: 0, orderBy: undefined, direction: 1 };

	function requestRows(offset = 0) {
		storeState.offset = Math.max(0, offset);
		send({ type: 'storeRows', path: storeState.path, table: storeState.table, filter: gridFilter.value, column: gridColumn.value, offset: storeState.offset, orderBy: storeState.orderBy, direction: storeState.direction });
	}

	function onStore(message) {
		store.hidden = false;
		storeState.path = message.path;
		storeState.tables = message.tables ?? [];
		storeTitle.textContent = `${message.path.split('/').pop()}${message.coreData ? ' (Core Data)' : ''}`;
		storeTitle.title = message.path;
		tableList.replaceChildren(...storeState.tables.map(table => {
			const item = element('button', `table-item${table.name === storeState.table ? ' selected' : ''}`);
			item.type = 'button';
			item.dataset.table = table.name;
			item.append(element('span', 'name', table.name), element('span', 'count', table.count === undefined ? table.type : String(table.count)));
			return item;
		}));
		gridTable.replaceChildren();
		gridStatus.textContent = message.error ?? `${storeState.tables.length} ${storeState.tables.length === 1 ? 'Table' : 'Tables'}`;
		gridStatus.classList.toggle('error', !!message.error);
		if (storeState.table && storeState.tables.some(table => table.name === storeState.table)) requestRows(storeState.offset);
		else storeState.table = undefined;
	}

	function onStoreRows(message) {
		if (message.path !== storeState.path || message.table !== storeState.table) return;
		storeState.count = message.count ?? 0;
		storeState.limit = message.limit ?? storeState.limit;
		const columns = (message.columns ?? []).map(column => column.name);
		const keep = gridColumn.value;
		gridColumn.replaceChildren(option('', 'All Columns'), ...columns.map(name => option(name, name)));
		gridColumn.value = columns.includes(keep) ? keep : '';
		gridStatus.classList.toggle('error', !!message.error);
		if (message.error) {
			gridStatus.textContent = message.error;
			gridTable.replaceChildren();
			return;
		}
		const rows = message.rows ?? [];
		const first = rows.length ? message.offset + 1 : 0;
		gridStatus.textContent = `${first}\u2013${message.offset + rows.length} of ${storeState.count} ${storeState.count === 1 ? 'Row' : 'Rows'}`;
		const table = element('table');
		const head = element('tr');
		for (const name of columns) {
			const th = element('th', undefined, name);
			th.dataset.column = name;
			if (name === storeState.orderBy) th.dataset.sorted = storeState.direction > 0 ? 'asc' : 'desc';
			head.append(th);
		}
		const thead = element('thead');
		thead.append(head);
		const tbody = element('tbody');
		for (const row of rows) {
			const tr = element('tr');
			for (const name of columns) {
				const value = row[name];
				const td = element('td', value === null ? 'null' : typeof value === 'number' ? 'number' : undefined, value === null ? 'NULL' : String(value));
				td.title = value === null ? 'NULL' : String(value);
				tr.append(td);
			}
			tbody.append(tr);
		}
		table.append(thead, tbody);
		gridTable.replaceChildren(table);
	}

	tableList.addEventListener('click', event => {
		const item = event.target.closest('[data-table]');
		if (!item) return;
		storeState.table = item.dataset.table;
		storeState.orderBy = undefined;
		storeState.direction = 1;
		gridFilter.value = '';
		gridColumn.value = '';
		for (const node of tableList.children) node.classList.toggle('selected', node === item);
		requestRows(0);
	});
	gridTable.addEventListener('click', event => {
		const column = event.target.closest('th')?.dataset.column;
		if (!column) return;
		storeState.direction = storeState.orderBy === column ? -storeState.direction : 1;
		storeState.orderBy = column;
		requestRows(0);
	});
	let gridTimer;
	gridFilter.addEventListener('input', () => {
		clearTimeout(gridTimer);
		gridTimer = setTimeout(() => storeState.table && requestRows(0), 250);
	});
	gridColumn.addEventListener('change', () => storeState.table && gridFilter.value && requestRows(0));
	gridBar.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (!storeState.table) return;
		if (action === 'page-prev' && storeState.offset > 0) requestRows(storeState.offset - storeState.limit);
		if (action === 'page-next' && storeState.offset + storeState.limit < storeState.count) requestRows(storeState.offset + storeState.limit);
	});
	storeHead.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		if (action === 'store-close') {
			store.hidden = true;
			storeState.path = undefined;
			storeState.table = undefined;
		} else if (action === 'store-reload' && storeState.path) {
			send({ type: 'reloadStore', path: storeState.path });
		}
	});

	// Snapshots.
	const snapshotsBar = element('div', 'bar');
	snapshotsBar.append(button('Save Snapshot...', 'snapshot-save', 'Copy the app\u2019s containers to App State\u2019s storage'), button('Reset App Data...', 'reset-app', 'Quit the app and empty its containers'), button('Launch App', 'launch-app'));
	const snapshotsTable = element('div', 'snapshots');
	panes.snapshots.append(snapshotsBar, snapshotsTable);

	function onSnapshots(message) {
		snapshotsTable.replaceChildren();
		if (message.error) {
			snapshotsTable.append(element('p', 'note warning', message.error));
			return;
		}
		if (!message.list?.length) {
			snapshotsTable.append(element('p', 'note muted', 'No snapshots of this app yet. Save Snapshot copies its data container and app group containers, so QA can come back to this state.'));
			return;
		}
		for (const item of message.list) {
			const row = element('div', 'snapshot');
			row.dataset.id = item.id;
			row.append(
				element('span', 'name', item.name || 'Snapshot'),
				element('span', 'muted', core.formatTime(Date.parse(item.created))),
				element('span', 'muted', item.device ? `${item.device.name} (${item.device.runtime})` : ''),
				element('span', 'muted', core.formatBytes(item.size)),
				button('Restore...', 'snapshot-restore'),
				button('Delete...', 'snapshot-delete'),
			);
			snapshotsTable.append(row);
		}
	}

	panes.snapshots.addEventListener('click', event => {
		const action = event.target.closest('[data-action]')?.dataset.action;
		const id = event.target.closest('[data-id]')?.dataset.id;
		if (action === 'snapshot-save') send({ type: 'saveSnapshot' });
		else if (action === 'reset-app') send({ type: 'resetApp' });
		else if (action === 'launch-app') send({ type: 'launch' });
		else if (action === 'snapshot-restore' && id) send({ type: 'restoreSnapshot', id });
		else if (action === 'snapshot-delete' && id) send({ type: 'deleteSnapshot', id });
	});

	// The picker and the tabs.
	function onApps(message) {
		const devices = message.devices ?? [];
		selected = message.selected;
		deviceSelect.replaceChildren(...(selected?.udid ? [] : [option('', devices.length ? 'Choose a Simulator' : 'No Booted Simulator')]), ...devices.map(device => option(device.udid, `${device.name} (${device.runtime})`)));
		deviceSelect.value = selected?.udid ?? '';
		const apps = message.apps ?? [];
		appSelect.replaceChildren(option('', apps.length ? 'Choose an App' : 'No Apps'), ...apps.map(item => option(item.bundleId, `${item.name} \u2014 ${item.bundleId}`)));
		appSelect.value = selected?.bundleId ?? '';
		appSelect.disabled = !selected?.udid;
		empty.hidden = !!selected?.bundleId;
		empty.textContent = message.error ?? (!devices.length ? 'No simulator is booted. Boot one, then Refresh.' : !selected?.udid ? 'Choose a simulator.' : 'Choose an app installed on this simulator.');
		if (message.tab) setTab(message.tab);
		else setTab(tab);
	}

	deviceSelect.addEventListener('change', () => deviceSelect.value && send({ type: 'selectApp', udid: deviceSelect.value }));
	appSelect.addEventListener('change', () => appSelect.value && send({ type: 'selectApp', udid: deviceSelect.value, bundleId: appSelect.value }));
	toolbar.addEventListener('click', event => {
		const target = event.target.closest('[data-action]');
		if (!target) return;
		if (target.dataset.action === 'tab') {
			setTab(target.dataset.tab);
			send({ type: 'tab', tab: target.dataset.tab });
		} else if (target.dataset.action === 'refresh') {
			send({ type: 'refresh' });
		}
	});

	window.addEventListener('message', event => {
		const message = event.data;
		switch (message?.type) {
			case 'apps':
				return onApps(message);
			case 'defaults':
				return onDefaults(message);
			case 'writeResult':
				if (message.error) showNotice(message.error);
				else if (message.ok) {
					showNotice(undefined);
					keyDialog.hidden = true;
					newKey.value = '';
					newValue.value = '';
				}
				return;
			case 'keychain':
				return onKeychain(message);
			case 'files':
				return onFiles(message);
			case 'listing':
				return onListing(message);
			case 'store':
				return onStore(message);
			case 'storeRows':
				return onStoreRows(message);
			case 'snapshots':
				return onSnapshots(message);
			case 'busy':
				busy.textContent = message.text ?? '';
				return;
		}
	});

	setTab(tab);
	send({ type: 'ready' });
})();
