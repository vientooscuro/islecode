'use strict';
// Opens a file's change in the native diff. The base side is a read-only document of a git blob or a snapshot.
const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { git } = require('./git');
const { guarded } = require('../../agent-workspace/lib/notify');

const say = guarded(vscode.window);

const SCHEME = 'rscode-review-map';
const MAX_DOCUMENT = 8 * 1024 * 1024;

/** `source`: `{ sha }`, `{ snapshot }` or `{}` for an empty side. */
const documentUri = (file, source) => vscode.Uri.from({ scheme: SCHEME, path: `/${file}`, query: JSON.stringify(source) });

/** Only a blob id of the current repository or a snapshot's own name is served, whatever a URI asks for. */
function contentProvider(root, directory) {
	return {
		async provideTextDocumentContent(uri) {
			const { sha, snapshot } = JSON.parse(uri.query || '{}');
			try {
				if (/^[0-9a-f]{40,64}$/.test(sha ?? '') && !/^0+$/.test(sha)) {
					return await git(root(), ['cat-file', 'blob', sha], { maxBuffer: MAX_DOCUMENT });
				}
				if (/^([0-9a-f]{40,64}|deleted)$/.test(snapshot ?? '')) {
					return await fs.readFile(path.join(directory, snapshot), 'utf8');
				}
				return '';
			} catch (error) {
				return error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'The file is too large to show.' : 'The content is not available any more.';
			}
		},
	};
}

async function openDiff(change, file, left, right, title, line) {
	const at = new vscode.Position(Math.max(0, (line ?? 1) - 1), 0);
	await vscode.commands.executeCommand('vscode.diff', left, right, `${path.posix.basename(file.path)} (${title})`, { preview: true, selection: new vscode.Range(at, at) });
}

/** The working file, or an empty side where there is none. */
const current = (change, file) => (file.status === 'D' ? documentUri(file.path, {}) : vscode.Uri.file(path.join(change.root, file.path)));

async function openChange(change, file, line) {
	if (file.submodule) {
		void say.showInformationMessage(`${file.path} is a submodule or a nested repository: review it in its own folder.`);
	} else if (file.newMode === '120000') {
		void say.showInformationMessage(`${file.path} is a symbolic link; it is not followed.`);
	} else if ((file.binary || file.status === 'U') && file.status !== 'D') {
		await vscode.commands.executeCommand('vscode.open', current(change, file), { preview: true });
	} else {
		const left = documentUri(file.oldPath ?? file.path, file.status === 'A' ? {} : { sha: file.oldSha });
		const first = line ?? file.signals[0]?.line ?? file.hunks[0]?.line;
		await openDiff(change, file, left, current(change, file), change.label === 'HEAD' ? 'Changes' : `Changes from ${change.label}`, first);
	}
}

async function openSinceReview(change, file, snapshot) {
	const left = documentUri(file.path, { snapshot: path.basename(snapshot) });
	await openDiff(change, file, left, current(change, file), 'Since Your Review');
}

module.exports = { SCHEME, contentProvider, openChange, openSinceReview };
