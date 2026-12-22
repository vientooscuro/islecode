'use strict';
const { startedAt } = require('./parse');

const GROUPS = [
	{ id: 'project', label: 'This Project' },
	{ id: 'worktree', label: 'Other Worktrees' },
	{ id: 'other', label: 'Other Projects' },
	{ id: 'system', label: 'System and Apps' },
];

function uptime(ms) {
	const minutes = Math.max(0, Math.floor(ms / 60_000));
	const hours = Math.floor(minutes / 60);
	return hours >= 48 ? `${Math.floor(hours / 24)}d` : hours ? `${hours}h ${minutes % 60}m` : minutes ? `${minutes}m` : '<1m';
}

const memory = bytes => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);

const portsLabel = ports => `${ports.slice(0, 3).map(port => `:${port}`).join(' ')}${ports.length > 3 ? ` +${ports.length - 3}` : ''}`;

/** What the description says, rounded so that an unchanged tree is not drawn again every reading. */
function details(row, now) {
	const where = row.group === 'worktree' ? row.branch : row.group === 'other' ? row.folder : '';
	const copies = row.copies > 1 ? `${row.copies} copies` : '';
	if (row.container) {
		return [where, 'Docker', row.image].filter(Boolean).join(' · ');
	}
	const cpu = row.cpu >= 1 ? `${Math.round(row.cpu)}% CPU` : '';
	// Who and how many first: a narrow side bar cuts the tail.
	return [where, row.by, copies, uptime(now - startedAt(row.started)), memory(row.rss), cpu].filter(Boolean).join(' · ');
}

function icon(vscode, row) {
	const color = name => new vscode.ThemeColor(name);
	if (row.group === 'system') {
		return new vscode.ThemeIcon('circle-outline');
	}
	const id = row.kind === 'container' ? 'package' : row.kind === 'database' ? 'database' : row.by === 'orphaned' ? 'debug-disconnect' : 'server-process';
	return new vscode.ThemeIcon(id, color(row.by === 'orphaned' || row.copies > 1 ? 'list.warningForeground' : 'charts.green'));
}

function contextValue(row) {
	const web = row.kind !== 'database' ? '.web' : '';
	const stop = row.canStop ? '.stop' : '';
	return row.container ? `container${web}${stop}` : `service${web}${row.terminal !== undefined ? '.terminal' : ''}${stop}`;
}

function tooltip(vscode, row) {
	const text = new vscode.MarkdownString();
	text.appendText(`${row.name} on ${row.ports.map(port => `port ${port}`).join(', ')}\n\n`);
	if (row.container) {
		text.appendText(`Docker container, image ${row.image}\n\n`);
	} else {
		text.appendText(`Process ${row.pid}${row.by ? `, ${row.by === 'orphaned' ? 'orphaned: its parent has exited' : `started by ${row.by}`}` : ''}\n\n`);
	}
	if (row.cwd) {
		text.appendText(`${row.cwd}\n\n`);
	}
	if (row.command) {
		text.appendCodeblock(row.command.slice(0, 600), 'text');
	}
	return text;
}

class ServicesProvider {
	constructor(vscode) {
		this.vscode = vscode;
		this.rows = [];
		this.changed = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.changed.event;
		this.shown = '';
	}

	update(rows) {
		this.rows = rows;
		const now = Date.now();
		const shown = rows.map(row => `${row.key} ${row.group} ${portsLabel(row.ports)} ${details(row, now)} ${contextValue(row)}`).join('\n');
		if (shown !== this.shown) {
			this.shown = shown;
			this.changed.fire();
		}
	}

	getChildren(element) {
		if (!element) {
			return GROUPS.filter(group => this.rows.some(row => row.group === group.id));
		}
		return element.label ? this.rows.filter(row => row.group === element.id) : [];
	}

	getTreeItem(element) {
		const { vscode } = this;
		if (element.label) {
			const item = new vscode.TreeItem(element.label, element.id === 'system' ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded);
			item.id = element.id;
			item.description = String(this.rows.filter(row => row.group === element.id).length);
			item.contextValue = 'group';
			return item;
		}
		const item = new vscode.TreeItem(`${portsLabel(element.ports)}  ${element.name}`, vscode.TreeItemCollapsibleState.None);
		item.id = element.key;
		item.description = details(element, Date.now());
		item.iconPath = icon(vscode, element);
		item.contextValue = contextValue(element);
		item.tooltip = tooltip(vscode, element);
		return item;
	}
}

module.exports = { ServicesProvider, uptime, memory, details, portsLabel };
