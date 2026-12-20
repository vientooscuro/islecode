'use strict';
// The editor of one `contents` file, without the vscode API: it reads the text, turns the page's messages into text edits and
// sends the page only what changed (test/session.test.ts). `host` is { getText, getVersion, post, applyEdits, showError, openText,
// ask, showUsages, run, info }.

const { open, plain } = require('./model');
const ops = require('./ops');
const { renameEntity, renameProperty } = require('./rename');
const { validate } = require('./messages');
const schema = require('./schema');
const { classOf } = require('./codegen-names');
const { attrOf } = require('./xml');

const CHUNK = 40;

function createSession(host) {
	let parsed;
	let model;
	let version = -1;
	let error;
	let started = false;
	let sent = new Map();
	let order = [];
	let diagnostics = [];

	function parse() {
		const text = host.getText();
		version = host.getVersion();
		try {
			parsed = open(text);
			model = plain(parsed);
			error = undefined;
		} catch (caught) {
			parsed = undefined;
			model = undefined;
			error = caught.message;
		}
	}

	const texts = () => new Map([...parsed.entities].map(([name, node]) => [name, parsed.doc.text.slice(node.start, node.end)]));

	const meta = () => ({
		attrs: model.attrs,
		fetchRequests: model.fetchRequests,
		configurations: model.configurations,
		composites: model.composites,
		elements: model.elements,
		unknown: model.unknown,
	});

	function sendAll() {
		if (!parsed) {
			host.post({ type: 'error', message: error });
			sent = new Map();
			order = [];
			return;
		}
		sent = texts();
		order = model.entities.map(entity => entity.name);
		host.post({ type: 'init', schema: schema.publicSchema(), meta: meta(), order, versions: host.info?.(), diagnostics });
		for (let i = 0; i < model.entities.length; i += CHUNK) {
			host.post({ type: 'entities', entities: model.entities.slice(i, i + CHUNK) });
		}
	}

	function sendDelta() {
		const next = texts();
		const changed = model.entities.filter(entity => sent.get(entity.name) !== next.get(entity.name));
		const remove = [...sent.keys()].filter(key => !next.has(key));
		const nextOrder = model.entities.map(entity => entity.name);
		const sameOrder = nextOrder.length === order.length && nextOrder.every((key, index) => key === order[index]);
		sent = next;
		order = nextOrder;
		host.post({ type: 'patch', entities: changed, remove, meta: meta(), ...(sameOrder ? {} : { order: nextOrder }) });
	}

	function documentChanged() {
		if (!started || version === host.getVersion()) {
			return;
		}
		const hadModel = Boolean(parsed);
		parse();
		if (diagnostics.length > 0) {
			diagnostics = [];
			host.post({ type: 'diagnostics', items: [] });
		}
		if (!parsed || !hadModel) {
			sendAll();
		} else {
			sendDelta();
		}
	}

	const entityClass = name => classOf(attrOf(parsed.entities.get(name), 'representedClassName') ?? '') || name;

	async function rename(message) {
		const { kind, entity, name, to } = message;
		const holder = kind === 'entity' ? parsed.entities.get(name) : parsed.entities.get(entity);
		if (!holder) {
			throw new Error(`There is no entity "${kind === 'entity' ? name : entity}".`);
		}
		const own = kind === 'entity' ? holder : require('./model').propertyNode(parsed, { entity, name }, kind);
		if (!own) {
			throw new Error(`There is no ${kind} "${name}".`);
		}
		let renamingId = false;
		if (to !== name && attrOf(own, 'elementID') === undefined) {
			const answer = await host.ask(`Set the Renaming ID of "${to}" to "${name}"? A lightweight migration needs it to carry the stored values over to the new name.`, ['Set Renaming ID', 'Rename Only']);
			if (answer === undefined) {
				return;
			}
			renamingId = answer === 'Set Renaming ID';
		}
		if (version !== host.getVersion()) {
			parse();
			if (!parsed) {
				throw new Error(error);
			}
		}
		const className = entityClass(kind === 'entity' ? name : entity);
		const result = kind === 'entity' ? renameEntity(parsed, { name, to, renamingId }) : renameProperty(parsed, { kind, entity, name, to, renamingId });
		if (result.edits.length === 0) {
			return;
		}
		if (!(await host.applyEdits(result.edits, version))) {
			host.showError('The file changed while it was edited. Try again.');
			return;
		}
		await host.showUsages({ entity: kind === 'entity' ? name : entity, className, property: kind === 'entity' ? undefined : name, to, kind, notes: result.notes });
	}

	/** Operations that return edits for one undo step, by message type. */
	const operations = {
		set: m => ops.setField(parsed, m),
		add: m => (m.kind === 'entity' ? ops.addEntity(parsed, m) : ops.addProperty(parsed, { ...m, type: m.attrType })),
		remove: m => (m.kind === 'entity' ? ops.removeEntity(parsed, m) : ops.removeProperty(parsed, m)),
		setUserInfo: m => ops.setUserInfo(parsed, m),
		setConstraints: m => ops.setConstraints(parsed, m),
		setIndexes: m => ops.setIndexes(parsed, m),
		addFetchRequest: m => ops.addFetchRequest(parsed, m),
		removeFetchRequest: m => ops.removeFetchRequest(parsed, m),
		setConfigurations: m => ops.setConfigurations(parsed, m),
		addComposite: m => ops.addComposite(parsed, m),
		removeComposite: m => ops.removeComposite(parsed, m),
		move: m => ops.moveMany(parsed, m),
	};

	async function onMessage(raw) {
		const message = validate(raw);
		if (!message) {
			host.showError('Ignored a message the Core Data editor does not understand.');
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
		if (message.type === 'command') {
			await host.run(message.command, message.version);
			return;
		}
		if (message.type === 'reveal') {
			await host.reveal?.(message);
			return;
		}
		if (version !== host.getVersion()) {
			parse();
		}
		if (!parsed) {
			host.showError(`The model is not valid and was left as it is: ${error}`);
			return;
		}
		try {
			if (message.type === 'rename') {
				await rename(message);
				return;
			}
			const { type, ...args } = message;
			const edits = operations[type](args);
			if (edits.length > 0 && !(await host.applyEdits(edits, version))) {
				host.showError('The file changed while it was edited. Try again.');
				// the page shows an optimistic value: send the truth back
				if (parsed) {
					sent = new Map();
					sendDelta();
				}
			} else if (edits.length === 0) {
				sent = new Map();
				sendDelta();
			}
		} catch (caught) {
			host.showError(caught.message);
			if (parsed) {
				sent = new Map();
				sendDelta();
			}
		}
	}

	/** Messages of momc, shown next to the entity or property they name. */
	function showDiagnostics(items) {
		diagnostics = items;
		host.post({ type: 'diagnostics', items });
	}

	return { onMessage, documentChanged, showDiagnostics, current: () => ({ parsed, model, version }) };
}

module.exports = { createSession };
