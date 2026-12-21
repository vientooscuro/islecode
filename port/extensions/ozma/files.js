'use strict';

// Save only after an explicit native action. Neither the worker nor the view
// needs the local destination, and file contents never enter a command reply.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const maxBytes = 32 * 1024 * 1024;
const types = new Map([
	['pdf', 'application/pdf'], ['odt', 'application/vnd.oasis.opendocument.text'],
	['txt', 'text/plain'], ['html', 'text/html'],
]);

function filename(operation) {
	const csv = operation.format === 'csv';
	let name = operation.filename ?? (csv ? 'UserView.csv' : operation.document_template?.name);
	if (typeof name !== 'string' || !name.trim() || name.length > 200 || /[<>:"/\\|?*\x00-\x1f\x7f]|^[.]|[. ]$/.test(name)) {
		throw Error('Invalid export file name.');
	}
	if (!path.extname(name)) name += csv ? '.csv' : '.pdf';
	const ext = path.extname(name).slice(1).toLowerCase();
	if (csv ? ext !== 'csv' : operation.format !== 'document' || !types.has(ext)) throw Error('Unsupported export format.');
	return { name, ext };
}

// OzmaCRM links.ts::attrToDocumentLink. A custom API host never grants
// permission to send its bearer token to a separate reporting service.
function report(base, ref, operation) {
	const url = new URL(base);
	if (url.protocol !== 'https:' || url.pathname !== '/api') throw Error('No document generator for this API endpoint.');
	const { name, ext } = filename(operation);
	url.pathname = '/report-generator/api/ozma/' + ref + '/generate/' + encodeURIComponent(name);
	if (operation.args != null && (typeof operation.args !== 'object' || Array.isArray(operation.args))) {
		throw Error('Invalid document arguments.');
	}
	url.search = new URLSearchParams(operation.args ?? {}).toString();
	if (url.href.length > 8192) throw Error('Document arguments are too long.');
	return { url: url.href, ext };
}

async function readBody(response, ext) {
	const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
	const overflow = () => new Error('The export exceeds 32 MiB.');
	const invalid = () => new Error('Unexpected export format.');
	try {
		if (Number(response.headers.get('content-length')) > maxBytes) throw overflow();
		if (ext && type !== types.get(ext) && !(type === 'application/octet-stream' && ['pdf', 'odt'].includes(ext))) throw invalid();
		if (!response.body) throw invalid();
		let bytes = new Uint8Array(4096), offset = 0;
		for await (const chunk of response.body) {
			const next = offset + chunk.byteLength;
			if (next > maxBytes) throw overflow();
			if (next > bytes.length) {
				const larger = new Uint8Array(Math.min(maxBytes, Math.max(bytes.length * 2, next)));
				larger.set(bytes);
				bytes = larger;
			}
			bytes.set(chunk, offset);
			offset = next;
		}
		if (!offset) throw invalid();
		const header = Buffer.from(bytes.buffer, 0, Math.min(5, offset)).toString('latin1');
		if ((ext === 'pdf' && header !== '%PDF-') || (ext === 'odt' && !header.startsWith('PK\x03\x04'))) throw invalid();
		return bytes.length === offset ? bytes : bytes.slice(0, offset);
	} catch (error) {
		await response.body?.cancel().catch(() => {});
		throw error;
	}
}

async function stat(file) {
	try { return await fs.lstat(file); }
	catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function choose(vscode, operation) {
	const { name, ext } = filename(operation);
	const selected = await vscode.window.showSaveDialog({
		title: operation.format === 'csv' ? 'Export UserView' : 'Save Document',
		defaultUri: vscode.Uri.file(path.join(os.homedir(), 'Downloads', name)),
		filters: { [ext.toUpperCase()]: [ext] },
	});
	if (!selected) return;
	const dest = selected.fsPath;
	if (selected.scheme !== 'file' || selected.authority || !dest || !path.isAbsolute(dest) ||
		/^[\\/]{2}/.test(dest) || path.extname(dest).toLowerCase() !== '.' + ext) throw Error('Invalid local file.');
	// The save panel confirms existing files. Do not replace symlinks, or
	// silently overwrite a different file that appeared during the request.
	const previous = await stat(dest);
	if (previous && !previous.isFile()) throw Error('Expected a regular file.');
	return { dest, previous };
}

async function save({ dest, previous }, bytes, current, active = () => true) {
	if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maxBytes) throw Error('Missing file.');
	if (!await current()) return false;
	const temp = path.join(path.dirname(dest), '.ozma-' + randomUUID() + '.tmp');
	const fileHandle = await fs.open(temp, 'wx', 0o600);
	let renamed = false;
	try {
		try { await fileHandle.writeFile(bytes); } finally { await fileHandle.close(); }
		if (!await current()) return false;
		if (previous) {
			const file = await stat(dest);
			if (!file?.isFile() || file.dev !== previous.dev || file.ino !== previous.ino || file.ctimeMs !== previous.ctimeMs) {
				throw new Error('Destination changed.');
			}
			if (!active()) return false;
			await fs.rename(temp, dest);
			renamed = true;
		} else {
			await fs.link(temp, dest);
		}
		return true;
	} finally {
		if (!renamed) await fs.unlink(temp).catch(() => {});
	}
}

module.exports = { report, readBody, choose, save };
