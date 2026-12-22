'use strict';
// Like ResourceMarkers in VS Code's markersModel.ts, merge duplicate owners
// and put errors before warnings, then sort by source location.
const path = require('node:path');
const fs = require('node:fs/promises');
const vscode = require('vscode');
const { insideWorkspace } = require('./safe');
const { issueKey, sourceAt, text, MAX_ISSUES } = require('./report-log');
const { projectName } = require('./report-history');

const OWNER = 'Xcode Build';

function diagnostics(scope) {
	const issues = new Map();
	const remaining = { error: MAX_ISSUES, warning: MAX_ISSUES };
	if (!scope || typeof vscode.languages?.getDiagnostics !== 'function') return issues;
	const containers = scope.containers.map(container => ({ project: projectName(container), directory: path.dirname(container.path) + '/' }))
		.sort((a, b) => b.directory.length - a.directory.length);
	for (const [uri, list] of vscode.languages.getDiagnostics()) {
		if (uri.scheme !== 'file') continue;
		const project = containers.find(item => uri.fsPath.startsWith(item.directory))?.project;
		for (const diagnostic of list) {
			const { severity, range, source: owner } = diagnostic;
			if (owner === OWNER || (severity !== vscode.DiagnosticSeverity.Error && severity !== vscode.DiagnosticSeverity.Warning)) continue;
			const source = sourceAt(scope.roots, uri.fsPath, range.start.line + 1, range.start.character + 1);
			if (!source) continue;
			const issue = {
				project: project ?? text(path.basename(scope.roots[source.root]), 96), message: text(diagnostic.message),
				severity: severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning', source,
				editor: true, sweetpad: owner?.toLowerCase() === 'sweetpad',
			};
			if (!issue.message) continue;
			const key = issueKey(issue);
			if (!issues.has(key)) {
				if (!remaining[issue.severity]) continue;
				remaining[issue.severity]--;
			} else if (issue.sweetpad) continue;
			issues.set(key, issue);
			if (!remaining.error && !remaining.warning) return issues;
		}
	}
	return issues;
}

function merge(build, editor, staleSweetPad = []) {
	const all = new Map();
	const unmatched = new Map(editor);
	for (const key of staleSweetPad) {
		if (unmatched.get(key)?.sweetpad) unmatched.delete(key);
	}
	// A shared file belongs to each target. Its one editor marker still has to
	// appear under the Editor Issues filter when the build reported it too.
	for (const [key, issue] of build ?? []) {
		all.set(key, { ...issue, build: true, editor: unmatched.delete(issueKey(issue)) });
	}
	for (const [key, issue] of unmatched) all.set(key, issue);
	return [...all.entries()].sort(([, a], [, b]) => a.severity.localeCompare(b.severity)
		|| a.project.localeCompare(b.project)
		|| (a.source?.relative ?? '').localeCompare(b.source?.relative ?? '')
		|| (a.source?.line ?? 0) - (b.source?.line ?? 0)
		|| (a.source?.column ?? 0) - (b.source?.column ?? 0));
}

async function checkedFile(source, roots) {
	const root = roots[source.root];
	if (!root) return;
	try {
		const file = await fs.realpath(path.join(root, source.relative));
		if (await insideWorkspace(file, roots) && (await fs.stat(file)).isFile()) return vscode.Uri.file(file);
	} catch {
		// A build can name generated files that have already gone away.
	}
}

function range(source) {
	const line = source.line - 1;
	const column = source.column - 1;
	return new vscode.Range(line, column, line, column);
}

// One pending batch per build. Replacing the batch invalidates in-flight
// realpath checks before they can put old diagnostics back into the editor.
function createPublisher() {
	const collection = vscode.languages?.createDiagnosticCollection?.('rscode-xcode-build');
	let current;
	function reset() {
		if (current) collection?.clear();
		current = undefined;
	}
	async function flush(batch) {
		batch.running = true;
		try {
			while (batch === current && batch.pending.size) {
				const [key, record] = batch.pending.entries().next().value;
				const uri = await checkedFile(record.source, batch.roots);
				if (batch !== current) return;
				batch.pending.delete(key);
				if (uri) collection.set(uri, record.items.slice());
			}
		} finally {
			batch.running = false;
		}
	}
	function publish(entry, roots) {
		if (!collection || !entry) return reset();
		if (entry !== current?.entry) {
			reset();
			current = { entry, roots, files: new Map(), pending: new Map(), published: new Set(), seen: 0, located: 0 };
		}
		const { issues, located } = entry.log;
		if (issues.size === current.seen && located === current.located) return;
		// A link error gets its source after it was seen, so then every issue is looked at again.
		for (const issue of [...issues.values()].slice(located === current.located ? current.seen : 0)) {
			const { message, severity } = issue;
			const source = issue.source ?? issue.anchor;
			if (!source) continue;
			const markerKey = issueKey(issue);
			if (current.published.has(markerKey)) continue;
			current.published.add(markerKey);
			const key = `${source.root}/${source.relative}`;
			if (!current.files.has(key)) current.files.set(key, { source, items: [] });
			const file = current.files.get(key);
			const marker = new vscode.Diagnostic(range(source), message,
				severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
			marker.source = OWNER;
			file.items.push(marker);
			current.pending.set(key, file);
		}
		current.seen = issues.size;
		current.located = located;
		if (!current.running) void flush(current).catch(() => {});
	}
	return { reset, publish, dispose() { reset(); collection?.dispose?.(); } };
}

module.exports = { checkedFile, createPublisher, diagnostics, merge, range };
