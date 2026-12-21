'use strict';
const { isDeepStrictEqual } = require('node:util');

const options = values => values.map(value => ({ label: value, value }));
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function fieldsFor(item, launch, fresh) {
	const fields = [];
	const add = (key, label, type, value, tab = 'Info', extra = {}) => fields.push({ key, label, type, value, tab, ...extra });
	const text = (key, label, tab, hint) => {
		if (item[key] === undefined || typeof item[key] === 'string') add(key, label, 'text', item[key] ?? '', tab, { hint });
	};
	if (launch) {
		if (fresh) {
			text('name', 'Name');
			text('type', 'Debugger Type', 'Info', 'Use an installed debugger ID, such as node or lldb-dap.');
			add('request', 'Request', 'select', 'launch', 'Info', { options: options(['launch', 'attach']) });
		}
		if (item.request !== 'attach' || item.program !== undefined) text('program', 'Program');
		for (const [key, label] of [['preLaunchTask', 'Before Launch'], ['postDebugTask', 'After Debugging']]) {
			text(key, label, 'Options', 'Task label');
		}
		for (const [key, label] of [['stopOnEntry', 'Stop on Entry'], ['trace', 'Trace']]) {
			if (typeof item[key] === 'boolean') add(key, label, 'boolean', item[key], 'Diagnostics');
		}
	} else {
		if (fresh) {
			text('label', 'Name');
			add('type', 'Task Type', 'select', 'process', 'Info', { options: options(['process', 'shell']) });
			add('group', 'Group', 'select', '', 'Info', { options: [{ value: '', label: 'None' }, ...options(['build', 'test'])] });
		}
		text('command', 'Command');
	}
	const opts = launch ? item : item.options ?? {};
	if (isObject(opts) && (opts.cwd === undefined || typeof opts.cwd === 'string')) add('cwd', 'Working Directory', 'text', opts.cwd ?? '', 'Options', { hint: '${workspaceFolder}' });
	if (typeof item.args === 'string') text('args', 'Arguments', 'Arguments');
	else if (item.args === undefined || (Array.isArray(item.args) && item.args.every(arg => typeof arg === 'string'))) {
		add('args', 'Arguments', 'arguments', (item.args ?? []).map(argument => ({ argument, enabled: true })), 'Arguments', { fixed: true });
	}
	if (isObject(opts) && (opts.env === undefined || (isObject(opts.env) && Object.values(opts.env).every(value => typeof value === 'string')))) {
		add('env', 'Environment Variables', 'environment', Object.entries(opts.env ?? {}).map(([key, value]) => ({ key, value, enabled: true })), 'Arguments', { fixed: true });
	}
	return fields;
}

function sectionActions(section, items) {
	const launch = section === 'launch';
	if (!Array.isArray(items)) throw new Error('Invalid ' + section + ' configuration.');
	return [...items, {}].flatMap((item, index) => {
		const fresh = index === items.length;
		if (!isObject(item) || (!launch && !fresh && !['shell', 'process'].includes(item.type))) return [];
		const group = item.group?.kind ?? item.group;
		const icon = launch ? 'play' : group === 'test' ? 'beaker' : 'tools';
		const label = fresh ? (launch ? 'New Launch' : 'New Task') : (launch ? item.name : item.label);
		const fields = fieldsFor(item, launch, fresh);
		if (!fields.length) return [];
		return [{ id: section + index, label: String(label || item.type || section), icon: fresh ? 'add' : icon,
			detail: fresh ? '' : String(launch ? [item.type, item.request].filter(Boolean).join(' · ') : group || item.type), fields }];
	});
}

function updateSection(section, items, actions) {
	const result = items.slice();
	const launch = section === 'launch';
	for (const action of sectionActions(section, items)) {
		const index = Number(action.id.slice(section.length));
		const updated = actions.find(candidate => candidate.id === action.id);
		const entry = { ...items[index] };
		let dirty = false;
		for (const [i, field] of action.fields.entries()) {
			let { value, key, type } = updated.fields[i];
			if (isDeepStrictEqual(field.value, value) && index !== items.length) continue;
			if (!isDeepStrictEqual(field.value, value)) dirty = true;
			if (type === 'arguments') value = value.map(row => row.argument);
			if (type === 'environment') value = Object.fromEntries(value.map(row => [row.key, row.value]));
			if (index === items.length && (value === '' || (typeof value === 'object' && !Object.keys(value).length))) continue;
			let target = entry;
			if (!launch && ['cwd', 'env'].includes(key)) target = entry.options = { ...entry.options };
			if (value === '') delete target[key];
			else target[key] = value;
		}
		if (!dirty) continue;
		if (index === items.length) {
			const name = launch ? 'name' : 'label';
			if (!entry[name]?.trim() || !(launch ? entry.type : entry.command)?.trim()) throw new Error(launch ? 'Enter a name and debugger type.' : 'Enter a name and command.');
			if (items.some(item => item?.[name] === entry[name])) throw new Error('That name is already in use.');
		}
		if (!launch && !entry.command && items[index]?.command) throw new Error('Enter a command.');
		result[index] = entry;
	}
	return result;
}

function projectEditor(title, key, read) {
	const sections = ['launch', 'tasks'];
	const sources = new Map(sections.map(section => [section, read(section)]));
	const model = () => sections.flatMap(section => sectionActions(section, sources.get(section).items));
	return {
		title, key, subtitle: 'Run and Debug · Project Settings', actions: model(),
		async save(actions) {
			const writes = [];
			for (const [section, source] of sources) {
				const items = updateSection(section, source.items, actions);
				const expected = source.items;
				if (isDeepStrictEqual(items, expected)) continue;
				const current = read(section);
				if (current.target !== source.target || !isDeepStrictEqual(current.items, expected)) throw new Error('Project settings changed. Reopen Edit Scheme.');
				writes.push(async () => {
					await current.update(items);
					source.items = items;
				});
			}
			for (const [index, write] of writes.entries()) {
				try {
					await write();
				} catch (error) {
					if (!index) throw error;
					// Rebase Revert and retry on the successful launch write. Keep the task draft.
					const partial = new Error('Launch configurations saved. Tasks could not be saved. ' + error.message);
					partial.savedActions = model();
					throw partial;
				}
			}
			return model();
		},
	};
}

module.exports = { projectEditor };
