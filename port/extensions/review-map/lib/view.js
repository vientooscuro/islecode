'use strict';
// The tree: groups, their files, and under a file what raised its signals and its hunks.
const vscode = require('vscode');
const path = require('node:path');
const { GROUPS } = require('./classify');
const { SIGNALS } = require('./signals');

const color = (icon, id) => new vscode.ThemeIcon(icon, id ? new vscode.ThemeColor(id) : undefined);
const GROUP_ICONS = { read: ['eye', 'list.warningForeground'], behavior: ['symbol-method'], tests: ['beaker'], docs: ['book'], probably: ['whole-word'], mechanical: ['gear'] };

/** Repository text in a tooltip: appendText escapes it, and the string is never trusted. */
function tooltip(file, state) {
	const text = new vscode.MarkdownString();
	text.appendText(file.oldPath ? `${file.oldPath} → ${file.path}` : file.path);
	text.appendText(`\n\n${file.binary ? 'Binary' : `${file.added} added, ${file.removed} removed`}`);
	if (file.importedBy) {
		text.appendText(` · imported by ${file.importedBy} ${file.importedBy === 1 ? 'file' : 'files'}`);
	}
	for (const signal of file.signals) {
		text.appendText(`\n\n${signal.label}, line ${signal.line}${signal.detail ? `: ${signal.detail}` : ''}`);
	}
	if (state === 'changed') {
		text.appendText('\n\nChanged since you reviewed it.');
	}
	return text;
}

function fileDescription(file, state) {
	const directory = path.posix.dirname(file.path);
	const parts = [
		state === 'changed' ? 'Changed since you reviewed it' : '',
		// The reasons come first: the row is cut at its end.
		file.signals.map(signal => signal.short ?? SIGNALS[signal.id][2]).join(', ') || file.note || '',
		file.binary ? '' : file.note === 'Renamed' ? '' : `+${file.added} −${file.removed}`,
		directory === '.' ? '' : directory,
	];
	return parts.filter(Boolean).join(' · ');
}

class MapProvider {
	/** `model` gives the current change (or undefined) and the review state of a file. */
	constructor(model) {
		this.model = model;
		this.emitter = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.emitter.event;
	}

	refresh() {
		this.emitter.fire();
	}

	getChildren(node) {
		const change = this.model.change;
		if (!change) {
			return [];
		}
		if (!node) {
			return GROUPS.map(group => ({ type: 'group', group, files: change.files.filter(file => file.group === group.id) })).filter(entry => entry.files.length);
		}
		if (node.type === 'group') {
			return node.files.map(file => ({ type: 'file', file }));
		}
		if (node.type !== 'file') {
			return [];
		}
		const { file } = node;
		const rows = [];
		if (this.model.state(file) === 'changed') {
			rows.push({ type: 'since', file });
		}
		rows.push(...file.signals.map(signal => ({ type: 'signal', file, signal })), ...file.hunks.map(hunk => ({ type: 'hunk', file, hunk })));
		if (file.truncated) {
			rows.push({ type: 'note', file, text: 'Diff too large: only its beginning was read' });
		}
		return rows;
	}

	getTreeItem(node) {
		const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
		if (node.type === 'group') {
			const { group, files } = node;
			const done = files.filter(file => this.model.state(file) === 'reviewed').length;
			const item = new vscode.TreeItem(group.label, group.id === 'read' || group.id === 'behavior' ? Expanded : Collapsed);
			item.id = `group:${group.id}`;
			item.description = done ? `${done} of ${files.length} reviewed` : `${files.length}`;
			item.iconPath = done === files.length ? color('pass-filled', 'testing.iconPassed') : color(...GROUP_ICONS[group.id]);
			item.contextValue = done === files.length ? 'group.done' : 'group.todo';
			return item;
		}
		const { file } = node;
		const open = line => ({ command: 'rscode.reviewMap.openChange', title: 'Open Change', arguments: [file.path, line] });
		if (node.type === 'file') {
			const state = this.model.state(file);
			const item = new vscode.TreeItem(path.posix.basename(file.path), Collapsed);
			item.id = `file:${file.path}`;
			item.description = fileDescription(file, state);
			item.tooltip = tooltip(file, state);
			item.iconPath = state === 'reviewed' ? color('pass-filled', 'testing.iconPassed')
				: state === 'changed' ? color('history', 'list.warningForeground')
					: file.group === 'read' ? color('warning', 'list.warningForeground') : color('circle-outline');
			item.contextValue = `file.${state}`;
			item.command = open();
			return item;
		}
		if (node.type === 'since') {
			const item = new vscode.TreeItem('Changed Since Your Review', None);
			item.iconPath = color('history', 'list.warningForeground');
			item.description = 'Show only what is new';
			item.command = { command: 'rscode.reviewMap.showSinceReview', title: 'Show Changes Since Review', arguments: [node] };
			return item;
		}
		if (node.type === 'signal') {
			const { signal } = node;
			const item = new vscode.TreeItem(signal.label, None);
			item.description = `line ${signal.line}${signal.detail ? ` · ${signal.detail}` : ''}`;
			item.iconPath = color('warning', 'list.warningForeground');
			item.command = open(signal.line);
			return item;
		}
		if (node.type === 'hunk') {
			const { hunk } = node;
			const item = new vscode.TreeItem(hunk.end > hunk.line ? `Lines ${hunk.line}–${hunk.end}` : `Line ${hunk.line}`, None);
			item.description = `+${hunk.added} −${hunk.removed} ${hunk.preview}`;
			item.iconPath = color('diff-modified');
			item.command = open(hunk.line);
			return item;
		}
		const item = new vscode.TreeItem(node.text, None);
		item.iconPath = color('info');
		return item;
	}
}

module.exports = { MapProvider };
