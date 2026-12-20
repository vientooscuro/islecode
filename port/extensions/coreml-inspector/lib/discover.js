'use strict';
// The models of a workspace, found by the workbench's file search (`workspace.findFiles`, ripgrep in its own thread),
// never by walking folders on the extension host. A package or a compiled model is found by the file that marks it.
const { locate } = require('./inspect');

const PATTERNS = ['**/*.mlmodel', '**/*.mlpackage/Manifest.json', '**/*.mlmodelc/coremldata.bin'];

/** Build products and dependencies: copies of the workspace's own models, or models that are not the workspace's. */
const DEFAULT_EXCLUDES = ['**/DerivedData/**', '**/build/**', '**/.build/**', '**/Build/Products/**', '**/Pods/**', '**/Carthage/Build/**', '**/SourcePackages/**', '**/node_modules/**', '**/.git/**', '**/*.xcarchive/**', '**/*.app/**', '**/*.framework/**'];

/** One glob for findFiles' exclude: `{a,b}` of the patterns, without empty or duplicate ones. */
function excludeGlob(patterns) {
	const list = [...new Set((patterns ?? []).filter(pattern => typeof pattern === 'string' && pattern.trim()).map(pattern => pattern.trim()))];
	if (!list.length) return undefined;
	return list.length === 1 ? list[0] : `{${list.join(',')}}`;
}

/**
 * Every model under the workspace: [{ kind, root }], each once (a package's model.mlmodel is the package), sorted by
 * path. `findFiles(include, exclude, maxResults, token)` is `vscode.workspace.findFiles` returning objects with fsPath.
 */
async function discover({ findFiles, excludes = DEFAULT_EXCLUDES, maxResults = 5000, token }) {
	const exclude = excludeGlob(excludes);
	const found = await Promise.all(PATTERNS.map(pattern => findFiles(pattern, exclude, maxResults, token)));
	const models = new Map();
	for (const uri of found.flat()) {
		const model = locate(uri.fsPath);
		if (model && !models.has(model.root)) {
			models.set(model.root, model);
		}
	}
	return { models: [...models.values()].sort((a, b) => a.root.localeCompare(b.root)), limited: found.some(list => list.length >= maxResults) };
}

/** Runs `task` over `items` with at most `limit` at a time, keeping the order. */
async function mapLimit(items, limit, task) {
	const out = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next++;
			out[index] = await task(items[index], index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}

const ORDERS = {
	name: { label: 'Name', compare: (a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root) },
	size: { label: 'Size', compare: (a, b) => (b.size ?? -1) - (a.size ?? -1) || a.name.localeCompare(b.name) },
	type: { label: 'Type', compare: (a, b) => Number(!a.typeLabel) - Number(!b.typeLabel) || (a.typeLabel ?? '').localeCompare(b.typeLabel ?? '') || a.name.localeCompare(b.name) },
	version: { label: 'Specification Version', compare: (a, b) => (b.specificationVersion ?? -1) - (a.specificationVersion ?? -1) || a.name.localeCompare(b.name) },
	path: { label: 'Path', compare: (a, b) => a.root.localeCompare(b.root) },
};

function sortModels(list, order) {
	return [...list].sort((ORDERS[order] ?? ORDERS.name).compare);
}

module.exports = { discover, excludeGlob, mapLimit, sortModels, ORDERS, PATTERNS, DEFAULT_EXCLUDES };
