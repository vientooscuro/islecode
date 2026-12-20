'use strict';
// The Core ML Models view: every model of the workspace with its size, type and specification version, sorted as
// chosen; a click opens the inspector. The search runs when the view is first shown and on Refresh; while the view
// is hidden nothing runs, and a watcher exists only while it shows.
const path = require('node:path');
const { discover, mapLimit, sortModels, ORDERS } = require('./discover');
const { summary, editorFile } = require('./inspect');
const format = require('../webview/format');

const VIEW = 'rscode.coremlInspector.models';
const SORT_KEY = 'rscode.coremlInspector.sort';
const STALE_MS = 60 * 1000;
const ICONS = { 'ML Program': 'symbol-method', 'Neural Network': 'circuit-board', Pipeline: 'type-hierarchy-sub' };

class ModelsView {
	constructor({ vscode, context, viewType, excludes, find = discover, summarize = summary, now = Date.now }) {
		this.vscode = vscode;
		this.context = context;
		this.viewType = viewType;
		this.excludes = excludes;
		this.find = find;
		this.summarize = summarize;
		this.now = now;
		this.changed = new vscode.EventEmitter();
		this.onDidChangeTreeData = this.changed.event;
		this.items = undefined;
		this.loading = undefined;
		this.loadedAt = 0;
		this.order = ORDERS[context.workspaceState.get(SORT_KEY)] ? context.workspaceState.get(SORT_KEY) : 'name';
		this.view = undefined;
		this.watcher = undefined;
		this.refreshTimer = undefined;
		this.generation = 0;
	}

	attach(view) {
		this.view = view;
		this.updateDescription();
		return view.onDidChangeVisibility(event => (event.visible ? this.shown() : this.hidden()));
	}

	shown() {
		if (this.interrupted) {
			this.interrupted = false;
			this.changed.fire(undefined);
		} else if (this.items && this.now() - this.loadedAt > STALE_MS) {
			this.refresh();
		}
		if (!this.watcher) {
			this.watcher = this.vscode.workspace.createFileSystemWatcher('**/*.{mlmodel,mlpackage,mlmodelc}');
			const later = () => this.refreshSoon();
			this.watcherEvents = [this.watcher.onDidCreate(later), this.watcher.onDidDelete(later)];
		}
	}

	hidden() {
		clearTimeout(this.refreshTimer);
		this.watcherEvents?.forEach(event => event.dispose());
		this.watcher?.dispose();
		this.watcher = undefined;
		if (this.loading && !this.items) {
			// A search cut short by hiding runs again when the view shows.
			this.cancel?.cancel();
			this.loading = undefined;
			this.generation++;
			this.interrupted = true;
		}
	}

	refreshSoon() {
		clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => this.refresh(), 1000);
	}

	refresh() {
		this.items = undefined;
		this.loading = undefined;
		this.generation++;
		this.changed.fire(undefined);
	}

	setOrder(order) {
		if (!ORDERS[order]) return;
		this.order = order;
		void this.context.workspaceState.update(SORT_KEY, order);
		this.updateDescription();
		this.changed.fire(undefined);
	}

	updateDescription() {
		if (this.view) this.view.description = `By ${ORDERS[this.order].label}`;
	}

	async load() {
		const generation = this.generation;
		const source = new this.vscode.CancellationTokenSource();
		this.cancel = source;
		try {
			if (this.view) this.view.message = 'Searching for models…';
			const { models, limited } = await this.find({ findFiles: (...args) => this.vscode.workspace.findFiles(...args), excludes: this.excludes(), token: source.token });
			const summaries = await mapLimit(models, 8, model => this.summarize(model).catch(() => ({ ...model, name: path.basename(model.root), typeLabel: 'Unreadable' })));
			if (generation !== this.generation) return this.items ?? [];
			this.items = summaries;
			this.loadedAt = this.now();
			if (this.view) this.view.message = summaries.length ? (limited ? 'Only the first models found are shown; exclude folders with the Core ML Inspector: Exclude setting.' : undefined) : 'No Core ML models in this workspace (.mlmodel, .mlpackage, .mlmodelc).';
			return summaries;
		} finally {
			source.dispose();
			if (this.cancel === source) this.cancel = undefined;
		}
	}

	async getChildren(element) {
		if (element) return [];
		this.loading ??= this.load();
		return sortModels(await this.loading, this.order);
	}

	getTreeItem(item) {
		const { vscode } = this;
		const tree = new vscode.TreeItem(item.name, vscode.TreeItemCollapsibleState.None);
		tree.description = format.modelLine(item);
		const relative = vscode.workspace.asRelativePath ? vscode.workspace.asRelativePath(item.root) : item.root;
		tree.tooltip = [relative, format.modelLine(item), item.encrypted ? 'Encrypted: only files and sizes can be shown.' : undefined].filter(Boolean).join('\n');
		tree.iconPath = new vscode.ThemeIcon(item.encrypted ? 'lock' : ICONS[item.typeLabel] ?? 'symbol-misc');
		tree.contextValue = 'coremlModel';
		tree.id = item.root;
		tree.command = { command: 'vscode.openWith', title: 'Open in Core ML Inspector', arguments: [vscode.Uri.file(editorFile(item)), this.viewType] };
		return tree;
	}

	dispose() {
		this.hidden();
		this.changed.dispose();
	}
}

module.exports = { ModelsView, VIEW, SORT_KEY };
