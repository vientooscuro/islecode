'use strict';

const { failure } = require('./errors');

/** The debug types that serve each family, best first, and what to install without one. */
const FAMILIES = {
	lldb: { types: ['lldb-dap'], name: 'LLDB DAP', query: 'llvm-vs-code-extensions.lldb-dap' },
	node: { types: ['node'], name: 'JavaScript Debugger', query: 'ms-vscode.js-debug' },
	go: { types: ['go'], name: 'Go', query: 'golang.go' },
	dotnet: { types: ['isle-csharp', 'coreclr'], name: 'IsleCode Debug for C#', query: 'islecode.isle-csharp-debug' },
	jvm: { types: ['isle-jvm', 'java'], name: 'IsleCode Java and Kotlin', query: 'islecode.isle-jvm-debug' },
	python: { types: ['debugpy', 'isle-python'], name: 'Python Debugger', query: 'ms-python.debugpy' },
	dart: { types: ['dart', 'isle-dart'], name: 'Dart', query: 'Dart-Code.dart-code' },
};

/** The installed and enabled debug type of a family. */
function debugType(vscode, family) {
	const { types, name, query } = FAMILIES[family];
	const installed = new Set(vscode.extensions.all.flatMap(extension => extension.packageJSON?.contributes?.debuggers ?? []).map(item => item.type));
	const type = types.find(candidate => installed.has(candidate));
	if (type) return type;
	throw failure(`Debugging this project needs the ${name} extension (${query}), which is not installed or disabled.`,
		'Search Extensions', 'workbench.extensions.search', query);
}

module.exports = { debugType, FAMILIES };
