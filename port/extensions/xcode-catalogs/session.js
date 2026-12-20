// The editor of one document, without the vscode API: it reads the text, turns the page's messages into text edits and
// sends the page only what changed (test/session.test.ts). `host` is { getText, getVersion, post, applyEdits, showError, openText }.
const { open, rowOf, rowsOf, languagesOf, operations } = require('./xcstrings');
const { validateStringsMessage } = require('./messages');

const CHUNK = 500;

function createStringsSession(host) {
	let doc;
	let version = -1;
	let error;
	// The text of each key's member as last sent, to find the rows an edit or another writer changed.
	let sent = new Map();
	let order = [];
	let started = false;
	const pending = new Set();

	const languages = () => {
		const found = doc ? languagesOf(doc) : [];
		for (const lang of pending) {
			if (found.includes(lang)) {
				pending.delete(lang);
			} else {
				found.push(lang);
			}
		}
		return found;
	};

	function parse() {
		const text = host.getText();
		version = host.getVersion();
		try {
			doc = open(text);
			error = undefined;
		} catch (caught) {
			doc = undefined;
			error = caught.message;
		}
	}

	function memberTexts() {
		const texts = new Map();
		for (const member of doc.strings?.m ?? []) {
			texts.set(member.k, doc.text.slice(member.s, member.e));
		}
		return texts;
	}

	function sendAll() {
		if (!doc) {
			host.post({ type: 'error', message: error });
			sent = new Map();
			order = [];
			return;
		}
		const rows = rowsOf(doc);
		sent = memberTexts();
		order = rows.map(row => row.k);
		host.post({ type: 'init', source: doc.source, languages: languages(), count: rows.length });
		for (let i = 0; i < rows.length; i += CHUNK) {
			host.post({ type: 'rows', rows: rows.slice(i, i + CHUNK) });
		}
	}

	function sendDelta() {
		const texts = memberTexts();
		const rows = [];
		const members = new Map((doc.strings?.m ?? []).map(member => [member.k, member]));
		for (const [key, text] of texts) {
			if (sent.get(key) !== text) {
				rows.push(rowOf(doc, members.get(key)));
			}
		}
		const remove = [...sent.keys()].filter(key => !texts.has(key));
		const nextOrder = [...texts.keys()];
		const sameOrder = nextOrder.length === order.length && nextOrder.every((key, index) => key === order[index]);
		sent = texts;
		order = nextOrder;
		host.post({ type: 'patch', rows, remove, languages: languages(), source: doc.source, ...(sameOrder ? {} : { order: nextOrder }) });
	}

	function documentChanged() {
		if (!started || version === host.getVersion()) {
			return;
		}
		const hadDoc = Boolean(doc);
		parse();
		if (!doc || !hadDoc) {
			sendAll();
		} else {
			sendDelta();
		}
	}

	async function onMessage(raw) {
		const message = validateStringsMessage(raw);
		if (!message) {
			host.showError('Ignored a message the String Catalog editor does not understand.');
			return;
		}
		if (message.type === 'ready') {
			started = true;
			parse();
			sendAll();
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
			if (message.type === 'addLanguage') {
				const edits = operations.addLanguage(doc, message);
				pending.add(message.lang);
				if (!edits.length) {
					sendDelta();
					return;
				}
				await host.applyEdits(edits, version);
				return;
			}
			const { type, ...args } = message;
			const edits = operations[type](doc, args);
			if (edits.length && !(await host.applyEdits(edits, version))) {
				host.showError('The file changed while it was edited. Try again.');
			}
		} catch (caught) {
			host.showError(caught.message);
		}
	}

	return { onMessage, documentChanged };
}

module.exports = { createStringsSession };
