'use strict';
// The New Dependencies tree: added dependencies, then major version changes, then what came along.
const vscode = require('vscode');
const path = require('path');
const { weightOf, SERIOUS } = require('./compare');
const { facts, hoverMarkdown, count } = require('./report');
const { registryPage } = require('./online');

const TRANSITIVE_SHOWN = 200;

function severityIcon(weight, plain = 'package') {
	const [id, color] =
		weight >= 80 ? ['error', 'errorForeground'] : weight >= SERIOUS ? ['warning', 'list.warningForeground'] : weight >= 15 ? ['info', 'editorInfo.foreground'] : [plain];
	return new vscode.ThemeIcon(id, color ? new vscode.ThemeColor(color) : undefined);
}

class DependenciesProvider {
	constructor(state) {
		this.state = state;
		this.changed = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.changed.event;
	}

	refresh() {
		this.changed.fire(undefined);
	}

	getChildren(node) {
		const model = this.state.model;
		if (!model) {
			return [];
		}
		if (!node) {
			const items = [...model.added, ...model.major].map(item => ({ type: 'dependency', item, model }));
			return model.transitive.length ? [...items, { type: 'transitive', model }] : items;
		}
		if (node.type === 'dependency' || node.type === 'package') {
			const found = node.item.findings.map((finding, i) => ({ type: 'finding', item: node.item, finding, key: i }));
			const text = node.type === 'dependency' ? facts(node.item, this.state.online(node.item)).map((fact, i) => ({ type: 'fact', item: node.item, fact, key: i })) : [];
			return [...found, ...text];
		}
		if (node.type === 'transitive') {
			const all = node.model.transitive;
			const shown = all.slice(0, TRANSITIVE_SHOWN).map(item => ({ type: 'package', item }));
			return all.length > shown.length ? [...shown, { type: 'more', count: all.length - shown.length }] : shown;
		}
		return [];
	}

	getTreeItem(node) {
		const { None, Collapsed } = vscode.TreeItemCollapsibleState;
		if (node.type === 'transitive') {
			const all = node.model.transitive;
			const changed = all.filter(item => item.changed).length;
			const added = all.length - changed;
			const label = [added ? count(added, 'transitive package') : '', changed ? (added ? `${changed} changed` : count(changed, 'changed transitive package')) : ''].filter(Boolean).join(', ');
			const row = new vscode.TreeItem(label, Collapsed);
			const flagged = all.filter(item => weightOf(item) >= SERIOUS).length;
			row.id = 'transitive';
			row.description = flagged ? `${flagged} to check` : '';
			row.iconPath = severityIcon(all.length ? weightOf(all[0]) : 0, 'type-hierarchy-sub');
			return row;
		}
		if (node.type === 'more') {
			return new vscode.TreeItem(`${node.count} more`, None);
		}
		if (node.type === 'fact') {
			const row = new vscode.TreeItem(node.fact, None);
			row.tooltip = node.fact;
			return row;
		}
		const item = node.item;
		if (node.type === 'finding') {
			const row = new vscode.TreeItem(node.finding.title, None);
			row.description = node.finding.detail;
			row.tooltip = node.finding.detail;
			row.iconPath = severityIcon(node.finding.weight, 'circle-small');
			row.contextValue = 'finding';
			return row;
		}
		const row = new vscode.TreeItem(item.name, node.type === 'dependency' || item.findings.length ? Collapsed : None);
		row.id = `${node.type}:${item.file}:${item.key}`;
		row.iconPath = severityIcon(weightOf(item));
		const page = registryPage(item) ? '-page' : '';
		if (node.type === 'package') {
			row.description = [item.version, item.findings[0]?.title].filter(Boolean).join(' · ');
			row.contextValue = `package${page}`;
			return row;
		}
		const dir = path.posix.dirname(item.file);
		const change = item.change === 'major' ? `${item.from} → ${item.version}` : item.version;
		row.description = [...(item.change === 'major' ? [change, item.findings[0]?.title] : [item.findings[0]?.title, change]), dir === '.' ? '' : dir, item.uncommitted ? 'not committed' : ''].filter(Boolean).join(' · ');
		row.tooltip = new vscode.MarkdownString(hoverMarkdown(item, this.state.online(item)));
		row.contextValue = `dependency${page}`;
		row.command = { command: 'rscode.dependencyGuard.openManifest', title: 'Open Manifest', arguments: [node] };
		return row;
	}
}

module.exports = { DependenciesProvider };
