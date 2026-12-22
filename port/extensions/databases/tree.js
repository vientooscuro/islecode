'use strict';

// The objects of a database project, in the place of a project's files: groups by kind, schemas
// when there are several, tables with their columns, and the saved queries.

const groups = {
	ozma: [['View', 'UserViews', 'layout'], ['Entity', 'Tables', 'table'], ['Action', 'Actions', 'zap'], ['Trigger', 'Triggers', 'broadcast'], ['Module', 'Modules', 'symbol-module']],
	mongodb: [['Collection', 'Collections', 'json']],
	default: [['Table', 'Tables', 'table'], ['View', 'Views', 'eye']],
};
const described = ['Table', 'View', 'Entity', 'Collection'];
const hasColumns = (engine, kind) => described.includes(kind) && !(engine === 'ozma' && kind === 'View');
const labels = { postgres: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mongodb: 'MongoDB', sqlite: 'SQLite', files: 'CSV / JSON Files', ozma: 'OzmaDB' };

// `host` answers what there is: `problem`, `profiles()`, `session(profile)`, `connecting(profile)`,
// `production(profile)`, `approved(profile)`, `location(profile)`, `queries()`, `queryable()` and `describe(session, item)`.
function create(vscode, host) {
	const changed = new vscode.EventEmitter();
	const { TreeItem, TreeItemCollapsibleState: State, ThemeIcon } = vscode;
	// Columns by session, so that a new login or a refresh reads them again.
	let columns = new WeakMap();

	function connection(profile) {
		const session = host.session(profile);
		if (session) return { type: 'connection', profile, session };
		return { type: host.connecting(profile) ? 'connecting' : 'offline', profile };
	}

	function objects(session, profile) {
		const engine = profile.engine;
		return (groups[engine] ?? groups.default).flatMap(([kind, label, icon]) => {
			const items = session.catalog.filter(item => item.kind === kind);
			return items.length ? [{ type: 'group', profile, session, kind, label, icon, items }] : [];
		});
	}

	const leaf = ({ session, profile, icon }, item) => ({ type: 'object', session, profile, icon, item });

	async function children(node) {
		if (!node) {
			if (host.problem) return [{ type: 'problem' }];
			const connections = host.profiles().map(connection);
			const queries = connections.length && host.queryable() ? [{ type: 'queries', files: await host.queries() }] : [];
			// One connection needs no row of its own: the project is named after it.
			if (connections.length === 1 && connections[0].session) return [...objects(connections[0].session, connections[0].profile), ...queries];
			return [...connections, ...queries];
		}
		if (node.type === 'connection') return objects(node.session, node.profile);
		if (node.type === 'queries') return node.files.map(file => ({ type: 'query', file }));
		if (node.type === 'group') {
			const schemas = [...new Set(node.items.map(item => item.schema))];
			if (schemas.length < 2) return node.items.map(item => leaf(node, item));
			return schemas.map(schema => ({ ...node, type: 'schema', schema, items: node.items.filter(item => item.schema === schema) }));
		}
		if (node.type === 'schema') return node.items.map(item => leaf(node, item));
		if (node.type === 'object') {
			const { session, item } = node;
			if (!columns.has(session)) columns.set(session, new Map());
			const known = columns.get(session), key = JSON.stringify([item.kind, item.schema, item.name]);
			if (!known.has(key)) known.set(key, host.describe(session, item));
			const reply = await known.get(key);
			if (reply.error) {
				known.delete(key);
				return [{ type: 'failed', error: reply.error }];
			}
			return reply.columns.map(column => ({ type: 'column', column, session, item }));
		}
		return [];
	}

	// Stable ids keep what is open and selected over a refresh and a new login.
	const idOf = node => node.item && !node.column ? JSON.stringify([node.profile.id, node.item.kind, node.item.schema, node.item.name, node.item.id]) : undefined;

	function item(node) {
		const make = (label, state, icon, context, extra) => Object.assign(new TreeItem(label, state), {
			...(icon && { iconPath: new ThemeIcon(icon) }), contextValue: context }, extra);
		const { profile } = node;
		switch (node.type) {
			case 'problem': return make('The Project File Cannot Be Read', State.None, 'warning', 'problem', {
				tooltip: host.problem, command: { command: 'rscode.databases.openProjectFile', title: 'Open Project File' } });
			case 'connection': return make(profile.name, State.Expanded, 'database', 'connection', {
				description: [labels[profile.engine], host.production(profile) && 'Production'].filter(Boolean).join(' · ') });
			case 'connecting': return make(profile.name, State.None, 'loading~spin', 'connecting', { description: 'Connecting…' });
			case 'offline': return make('Connect to ' + profile.name, State.None, 'plug', 'offline', {
				// The address of a connection nobody used here yet: the click decides about it.
				description: host.approved(profile) ? labels[profile.engine] : labels[profile.engine] + ' · ' + host.location(profile),
				command: { command: 'rscode.databases.connect', title: 'Connect', arguments: [node] } });
			case 'group': return make(node.label, ['View', 'Table', 'Entity', 'Collection'].includes(node.kind) ? State.Expanded : State.Collapsed, undefined, 'group', {
				id: JSON.stringify([profile.id, node.kind]), description: String(node.items.length) });
			case 'schema': return make(node.schema || 'default', State.Collapsed, 'symbol-namespace', 'schema', {
				id: JSON.stringify([profile.id, node.kind, node.schema]), description: String(node.items.length) });
			case 'object': return make(node.item.name, hasColumns(profile.engine, node.item.kind) ? State.Collapsed : State.None, node.icon,
				'object' + (profile.engine === 'ozma' && node.item.kind === 'View' ? '.userView' : '') + (hasColumns(profile.engine, node.item.kind) ? '.data' : '.code'), {
					id: idOf(node), tooltip: [node.item.schema, node.item.name].filter(Boolean).join('.'),
					command: { command: 'rscode.databases.openObject', title: 'Open', arguments: [node] } });
			case 'column': {
				const { name, type, key, references, nullable } = node.column;
				return make(name, State.None, key ? 'key' : references ? 'references' : 'symbol-field', 'column', {
					description: type, tooltip: [name + (type ? ' · ' + type : ''), key && 'Primary key', nullable === false && 'Not null', references && 'References ' + references].filter(Boolean).join('\n') });
			}
			case 'queries': return make('Queries', State.Expanded, undefined, 'queries', { id: 'queries', description: node.files.length ? String(node.files.length) : 'None saved yet' });
			case 'query': return make(node.file.name, State.None, 'file-code', 'query', {
				id: 'query:' + node.file.name, resourceUri: node.file.uri, command: { command: 'vscode.open', title: 'Open', arguments: [node.file.uri] } });
			default: return make(node.error, State.None, 'error', 'failed');
		}
	}

	return {
		onDidChangeTreeData: changed.event, getChildren: children, getTreeItem: item,
		refresh(forget) {
			if (forget) columns = new WeakMap();
			changed.fire();
		},
	};
}

module.exports = { create, hasColumns, labels };
