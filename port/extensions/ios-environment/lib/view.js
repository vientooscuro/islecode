'use strict';
// The Environment tree: one row per check with its verdict and one-line why; its children are the actions, then the
// details. `update` coalesces the probes' partial results into one refresh of the tree per frame budget.

const ICONS = {
	ok: ['pass', 'testing.iconPassed'],
	warning: ['warning', 'problemsWarningIcon.foreground'],
	error: ['error', 'problemsErrorIcon.foreground'],
	pending: ['loading~spin', undefined],
};

class EnvironmentTree {
	constructor(vscode) {
		this.vscode = vscode;
		this.results = [];
		this.changed = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.changed.event;
		this.timer = undefined;
	}

	update(results) {
		this.results = results;
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.changed.fire(undefined);
		}, 100);
	}

	dispose() {
		clearTimeout(this.timer);
		this.changed.dispose();
	}

	getChildren(element) {
		if (!element) return this.results.map(result => ({ kind: 'check', result }));
		if (element.kind !== 'check') return [];
		const { result } = element;
		return [
			...result.actions.map(action => ({ kind: 'action', action, parent: result.id })),
			...result.details.map((text, index) => ({ kind: 'detail', text, parent: result.id, index })),
		];
	}

	getTreeItem(element) {
		const { TreeItem, TreeItemCollapsibleState: State, ThemeIcon, ThemeColor } = this.vscode;
		if (element.kind === 'check') {
			const { result } = element;
			const hasChildren = result.actions.length + result.details.length > 0;
			const item = new TreeItem(result.label, !hasChildren ? State.None : result.status === 'warning' || result.status === 'error' ? State.Expanded : State.Collapsed);
			item.id = `check:${result.id}:${result.status}`;
			item.description = result.summary;
			item.tooltip = [result.summary, ...result.details].join('\n');
			const [icon, color] = ICONS[result.status] ?? ICONS.pending;
			item.iconPath = new ThemeIcon(icon, color && new ThemeColor(color));
			item.contextValue = `check.${result.status}`;
			return item;
		}
		if (element.kind === 'action') {
			const item = new TreeItem(element.action.title, State.None);
			item.id = `action:${element.parent}:${element.action.command}:${element.action.title}`;
			item.iconPath = new ThemeIcon('run');
			item.command = { command: element.action.command, title: element.action.title, arguments: element.action.args };
			return item;
		}
		const item = new TreeItem(element.text, State.None);
		item.id = `detail:${element.parent}:${element.index}`;
		item.tooltip = element.text;
		return item;
	}
}

module.exports = { EnvironmentTree, ICONS };
