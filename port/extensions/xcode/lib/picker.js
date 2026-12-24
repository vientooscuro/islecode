'use strict';
const vscode = require('vscode');

const CODICONS = {
	app: 'window', framework: 'symbol-interface', library: 'library', tests: 'beaker', extension: 'extensions', package: 'package', command: 'terminal',
	mac: 'device-desktop', iphone: 'device-mobile', ipad: 'device-mobile', watch: 'watch', tv: 'device-desktop', vision: 'device-mobile',
	edit: 'edit', new: 'add', manage: 'settings-gear', clear: 'clear-all',
};

function productIcon(productType = '') {
	const type = productType.replace(/^com\.apple\.product-type\./, '');
	if (type.startsWith('application')) return 'app';
	if (type.startsWith('framework')) return 'framework';
	if (type.includes('library')) return 'library';
	if (type.includes('test')) return 'tests';
	if (type.includes('extension') || type === 'xpc-service') return 'extension';
	if (type === 'tool') return 'command';
	return 'package';
}

function stillCurrent(env, signal) {
	const { root, discovery } = env;
	const container = env.container?.path;
	return () => vscode.workspace.isTrusted && !signal?.aborted && env.root === root
		&& env.container?.path === container && env.discovery === discovery;
}

// Match extHostQuickOpen.ts::showQuickPick. Handles include separators. Neither
// project models nor the IDs needed to apply a choice cross the UI boundary.
async function pick(kind, title, items, signal) {
	if (signal?.aborted || !vscode.workspace.isTrusted || !items.some(item => !item.separator)) return;
	const rows = items.map(({ label, icon, appIcon, description, active, simulator, separator }) => separator
		? { label, separator: true }
		: { label, icon, ...(appIcon && { appIcon }), ...(description && { description }), ...(active && { active }), ...(simulator && { simulator }) });
	let index;
	try {
		index = await vscode.commands.executeCommand('_islecode.xcode.pick', { kind, title, items: rows });
	} catch (error) {
		if (error.name === 'Canceled' || error.name === 'AbortError') return;
		// VS Code and earlier builds have no native picker.
	}
	if (signal?.aborted || !vscode.workspace.isTrusted) return;
	if (index === undefined) {
		const choices = rows.map((row, index) => row.separator
			? { label: row.label, kind: vscode.QuickPickItemKind.Separator }
			: { index, label: `${row.active ? '$(check) ' : ''}$(${CODICONS[row.icon]}) ${row.label}`, description: row.description });
		index = (await vscode.window.showQuickPick(choices, { title, matchOnDescription: true }))?.index;
	}
	if (Number.isInteger(index) && !items[index]?.separator && !signal?.aborted && vscode.workspace.isTrusted) return items[index];
}

module.exports = { pick, productIcon, stillCurrent };
