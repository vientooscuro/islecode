'use strict';

const reportArgs = xcresult => ['xccov', 'view', '--report', '--json', xcresult];
const fileArgs = (xcresult, path) => ['xccov', 'view', '--archive', '--json', '--file', path, xcresult];

function parse(text) {
	try {
		return JSON.parse(text);
	} catch {
		throw new Error('xccov did not print JSON');
	}
}

// `xccov view --report --json`: the files with their line totals. A file built into two targets is listed once,
// with the larger total; test bundles are left out unless asked for.
function parseReport(text, { includeTests = false } = {}) {
	const files = new Map();
	for (const target of parse(text).targets ?? []) {
		if (!includeTests && target.name?.endsWith('.xctest')) {
			continue;
		}
		for (const file of target.files ?? []) {
			const known = files.get(file.path);
			if (!known || file.coveredLines > known.covered) {
				files.set(file.path, { path: file.path, name: file.name, target: target.name, covered: file.coveredLines, total: file.executableLines });
			}
		}
	}
	return [...files.values()];
}

// `xccov view --archive --json --file <path>`: { <path>: [{ line, isExecutable, executionCount }] }.
function parseFileLines(text) {
	const json = parse(text);
	const lines = Object.values(json).flat();
	return lines.filter(line => line.isExecutable).map(line => ({ line: line.line, count: line.executionCount ?? 0 }));
}

module.exports = { reportArgs, fileArgs, parseReport, parseFileLines };
