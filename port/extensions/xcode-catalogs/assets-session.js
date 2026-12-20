// The editor of one Contents.json, without the vscode API (test/assets-session.test.ts). `host` is { kind, getText,
// getVersion, post, applyEdits, showError, openText, listFiles, writeFile, pickFile, fileUri }.
const { open, viewOf, operations, safeFileName, uniqueName } = require('./xcassets');
const { validateAssetMessage } = require('./messages');

const FILE_OPS = new Set(['dropFile', 'pickFile']);
const KIND_OPS = { colorset: ['setColor', 'addColor', 'removeColor'], imageset: ['addSlot', 'removeSlot', 'setFile', 'clearFile', 'setProp'], appiconset: ['addSlot', 'removeSlot', 'setFile', 'clearFile'] };

function createAssetsSession(host) {
	let doc;
	let version = -1;
	let error;
	let started = false;

	function parse() {
		version = host.getVersion();
		try {
			doc = open(host.getText(), host.kind);
			error = undefined;
		} catch (caught) {
			doc = undefined;
			error = caught.message;
		}
	}

	function send() {
		if (!doc) {
			host.post({ type: 'error', message: error });
			return;
		}
		const view = viewOf(doc);
		if (host.displayName) view.name = host.displayName;
		for (const slot of view.images ?? []) {
			const name = safeFileName(slot.filename);
			if (name) {
				slot.src = host.fileUri(name);
			}
		}
		host.post({ type: 'model', view });
	}

	function documentChanged() {
		if (started && version !== host.getVersion()) {
			parse();
			send();
		}
	}

	async function apply(edits) {
		if (edits.length && !(await host.applyEdits(edits, version))) {
			host.showError('The file changed while it was edited. Try again.');
		}
	}

	async function store(index, name, bytes) {
		const safe = safeFileName(name);
		if (!safe) {
			host.showError(`"${String(name).slice(0, 80)}" is not an image file name.`);
			return;
		}
		operations.clearFile(doc, { index }); // throws for an index outside the set, before anything is written
		const final = uniqueName(new Set(await host.listFiles()), safe);
		await host.writeFile(final, bytes);
		if (version !== host.getVersion()) {
			parse();
		}
		await apply(operations.setFile(doc, { index, filename: final }));
	}

	async function onMessage(raw) {
		const message = validateAssetMessage(raw);
		if (!message) {
			host.showError('Ignored a message the Asset Catalog editor does not understand.');
			return;
		}
		if (message.type === 'ready') {
			started = true;
			parse();
			send();
			return;
		}
		if (message.type === 'openText') {
			host.openText();
			return;
		}
		if (version !== host.getVersion()) {
			parse();
		}
		if (!doc) {
			host.showError(`The file is not valid and was left as it is: ${error}`);
			return;
		}
		try {
			if (FILE_OPS.has(message.type)) {
				if (message.type === 'pickFile') {
					operations.clearFile(doc, { index: message.index });
					const picked = await host.pickFile();
					if (picked) {
						await store(message.index, picked.name, picked.bytes);
					}
				} else {
					await store(message.index, message.name, ArrayBuffer.isView(message.data) ? new Uint8Array(message.data.buffer, message.data.byteOffset, message.data.byteLength) : new Uint8Array(message.data));
				}
				return;
			}
			if (!KIND_OPS[host.kind].includes(message.type)) {
				host.showError('That change does not apply to this kind of asset.');
				return;
			}
			const { type, ...args } = message;
			await apply(operations[type](doc, args));
		} catch (caught) {
			host.showError(caught.message);
		}
	}

	return { onMessage, documentChanged };
}

module.exports = { createAssetsSession };
