'use strict';
// The editor of one document without the vscode API: it reads the text, turns the page's messages into text edits and
// sends the page only what changed (test/session.test.ts). `host` is { getText, getVersion, post, applyEdits, showError,
// openText, reveal }.
const { openDocument } = require('./lib/model');
const { documentScenes, sceneOutline, segueArrows } = require('./lib/outline');
const { addMenuCommand } = require('./lib/main-menu');
const { inspect } = require('./lib/inspect');
const { setVariation, removeVariation } = require('./lib/variations');
const { setField } = require('./lib/props');
const edit = require('./lib/edit');
const structure = require('./lib/structure');
const codeconn = require('./lib/codeconn');
const { attr, elements } = require('./lib/xml');
const { validate } = require('./messages');
const { symbolStyle } = require('./lib/preferred-symbol');
const { SYSTEM_COLORS } = require('./lib/colors');
const { labelOf, uikitName } = require('./lib/schema');

const CHUNK = 8;

function requestedAssets(doc) {
	const images = new Set(), colors = new Set(), symbols = new Set();
	const visit = node => {
		if (node.name === 'resources') return;
		const target = attr(node, 'catalog') === 'system' ? symbols : images;
		for (const field of node.attrs) {
			if (target.size >= 48) break;
			if (/^(?:image|(?:highlighted|selected|landscape|largeContentSize|background|minimumValue|maximumValue|progress|track)Image)$/.test(field.n) ||
				(node.name === 'textField' && (field.n === 'background' || field.n === 'disabledBackground'))) {
				const name = attr(node, field.n);
				if (target === symbols) {
					if (!name || !/^[a-zA-Z0-9._-]{1,128}$/.test(name)) continue;
					const owner = node.name === 'imageReference' ? node.parent : node;
					const weight = owner && ['image', 'highlightedImage'].includes(attr(node, 'key') ?? field.n) && symbolStyle(owner)?.weight;
					target.add(weight ? name + '@' + weight : name);
				} else if (name) target.add(name);
			}
		}
		if (node.name === 'color' && attr(node, 'name') && colors.size < 128) colors.add(attr(node, 'name'));
		for (const child of elements(node)) visit(child);
	};
	visit(doc.root);
	return { images: [...images], colors: [...colors], ...(symbols.size ? { symbols: [...symbols] } : {}), scale: 2 };
}

function createSession(host) {
	let lastAssets;
	function refreshAssets(reset = false) {
		if (!host.loadAssets || !doc) return;
		const request = requestedAssets(doc);
		const key = JSON.stringify(request);
		if (!reset && lastAssets?.key === key) return;
		const token = { key };
		lastAssets = token;
		const post = assets => {
			if (lastAssets === token) host.post({ type: 'assets', ...assets });
		};
		void host.loadAssets(request).then(post, () => post({ images: [], colors: [] }));
	}
	let doc;
	let version = -1;
	let error;
	let selected;
	let selectedConnection, selectedConstraint, selectedBar = {};
	let traits;
	let started = false;
	// The outline of each scene as last sent (its JSON), to find the scenes an edit or another writer changed.
	let sent = new Map();
	let order = [];

	function parse() {
		const text = host.getText();
		version = host.getVersion();
		try {
			doc = openDocument(text);
			error = undefined;
		} catch (caught) {
			doc = undefined;
			error = caught.message;
		}
	}

	const meta = () => ({ kind: doc.kind, platform: doc.platform, launchScreen: doc.launchScreen,
		rootTypes: doc.supported && doc.kind === 'xib' ? structure.topLevelKinds(doc).map(kind => ({
			kind, group: /[Cc]ontroller$/.test(kind) ? 'Controllers' : ['customObject', 'externalObject'].includes(kind) ? 'Objects' : 'Views',
			label: labelOf(kind), cls: uikitName(kind), topLevel: true,
		})) : undefined,
		sceneTypes: doc.supported && doc.kind === 'storyboard' && !doc.launchScreen ? structure.sceneKinds(doc).map(kind => ({ kind, group: 'Scenes', label: kind === 'menu' ? 'Main Menu' : labelOf(kind), cls: uikitName(kind) })) : [],
		limitations: doc.launchScreen ? codeconn.launchScreenIssues(doc).map(issue => ({ ...issue, id: doc.connections.get(issue.id)?.owner?.id ?? issue.id })) : undefined, supported: doc.supported, device: doc.device, initial: doc.initialViewController, arrows: segueArrows(doc), resources: { images: [...new Set(doc.resources.images.filter(i => attr(i.el, 'catalog') !== 'system').map(i => i.name))], colors: doc.resources.colors.map(c => c.name) } });

	const classes = new Map();
	let loading;
	function sendInspect(reset) {
		const data = selected && doc ? inspect(doc, selected, selectedConnection, selectedConstraint, selectedBar) ?? null : null;
		const name = data?.canHaveRuntime && !doc.launchScreen && attr(doc.objects.get(selected).el, 'customClass');
		if (data) data.revision = version;
		if (loading && loading.name !== name) {
			loading.abort.abort();
			loading = undefined;
		}
		if (host.inspectables && name && codeconn.validClass(name)) {
			if (classes.has(name)) {
				if (classes.get(name).length) {
					data.inspectables = classes.get(name);
					data.customClass = name;
				}
			} else if (!loading) {
				const request = { name, abort: new AbortController() };
				loading = request;
				const done = fields => {
					if (loading !== request || disposed) return;
					loading = undefined;
					if (classes.size >= 32) classes.delete(classes.keys().next().value);
					classes.set(name, fields);
					if (fields.length) sendInspect();
				};
				void host.inspectables(name, request.abort.signal).then(done, () => done([]));
			}
		}
		host.post({ type: 'inspect', id: selected, data, ...(reset ? { reset } : {}) });
	}

	function refreshClasses() {
		classes.clear();
		loading?.abort.abort();
		loading = undefined;
		if (selected && doc && !disposed) sendInspect();
	}

	const keyOf = (scene, index) => scene.id ?? `#${index}`;

	function sendAll() {
		sent = new Map();
		order = [];
		if (!doc) {
			host.post({ type: 'error', message: error });
			return;
		}
		const scenes = documentScenes(doc);
		host.post({ type: 'init', ...meta(), colors: SYSTEM_COLORS, count: scenes.length });
		const outlines = scenes.map(scene => sceneOutline(doc, scene, traits));
		outlines.forEach((outline, index) => {
			sent.set(keyOf(scenes[index], index), JSON.stringify(outline));
			order.push(keyOf(scenes[index], index));
		});
		for (let i = 0; i < outlines.length; i += CHUNK) {
			host.post({ type: 'scenes', scenes: outlines.slice(i, i + CHUNK) });
		}
		sendInspect();
		refreshAssets(true);
	}

	function sendDelta() {
		const scenes = documentScenes(doc);
		const next = new Map();
		const changed = [];
		scenes.forEach((scene, index) => {
			const outline = sceneOutline(doc, scene, traits);
			const json = JSON.stringify(outline);
			next.set(keyOf(scene, index), json);
			if (sent.get(keyOf(scene, index)) !== json) {
				changed.push(outline);
			}
		});
		const remove = [...sent.keys()].filter(key => !next.has(key));
		const nextOrder = [...next.keys()];
		const sameOrder = nextOrder.length === order.length && nextOrder.every((key, index) => key === order[index]);
		sent = next;
		order = nextOrder;
		for (let i = 0; i < Math.max(changed.length, 1); i += CHUNK) {
			host.post({ type: 'patch', ...meta(), scenes: changed.slice(i, i + CHUNK), remove: i === 0 ? remove : [], ...(sameOrder ? {} : { order: nextOrder }) });
		}
		sendInspect();
		refreshAssets();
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

	async function apply(edits) {
		if (edits.length === 0) {
			return;
		}
		if (!(await host.applyEdits(edits, version))) {
			throw new Error('The file changed while it was edited. Try again.');
		}
		return true;
	}

	const entryOf = id => {
		const entry = doc.objects.get(id);
		if (!entry) {
			throw new Error('The object is gone.');
		}
		return entry;
	};

	// A connection to code: the line goes into the class found by the host, the element into the document.
	async function connect(m) {
		const controller = entryOf(m.controller);
		const source = entryOf(m.source);
		if (controller.reference || source.reference) throw new Error('A storyboard reference cannot connect to code.');
		const className = attr(controller.el, 'customClass');
		if (className && !codeconn.validClass(className)) {
			throw new Error('The class name of the view controller is not a valid name.');
		}
		const filesOwner = doc.kind === 'xib' && attr(controller.el, 'placeholderIdentifier') === 'IBFilesOwner';
		const responder = controller.kind === 'placeholder' && m.existing && !m.collection && m.kind === 'action' &&
			inspect(doc, source.id)?.connections.responder === controller.id;
		if (controller.kind !== 'controller' && !filesOwner && !responder) throw new Error('Select a view controller or the File\'s Owner.');
		if (m.existing) {
			const { owner, spec } = codeconn.connectionElement(doc, m.kind, m);
			return apply(codeconn.addConnectionEdits(doc, owner, spec));
		}
		if (!className) {
			if (filesOwner) throw new Error("Set the Class of the File's Owner in Identity first.");
			throw new Error('Set the Class of the view controller in the Identity inspector first.');
		}
		const before = version;
		const found = await host.classSource?.(className);
		if (disposed || version !== before || host.getVersion() !== before) {
			if (!disposed) host.showError('The document changed during class lookup. Try again.');
			return false;
		}
		if (!found || found.files.length === 0) {
			throw new Error(`The class ${className} was not found in the Swift or Objective-C files of the workspace.`);
		}
		const declared = found.files.some(file => m.kind === 'outlet'
			? codeconn.hasMember(file.text, className, m.name)
			: codeconn.hasAction(file.text, m.name));
		if (declared) throw new Error('This member already exists. Select Connect Existing to use it.');
		const spec = { name: m.name, type: codeconn.outletType(source), collection: m.collection };
		const swiftFile = found.files.find(file => file.path.endsWith('.swift') && codeconn.findSwiftClass(file.text, className));
		const code = [];
		if (swiftFile) {
			const edit = codeconn.swiftOutline(swiftFile.text, className, m.kind, spec);
			code.push({ path: swiftFile.path, ...edit });
		} else {
			const h = found.files.find(file => file.path.endsWith('.h'));
			const mm = found.files.find(file => file.path.endsWith('.m') || file.path.endsWith('.mm'));
			const edits = codeconn.objcEdits({ h: h?.text, m: mm?.text }, className, m.kind, spec);
			if (!edits) {
				throw new Error(`No place for the ${m.kind} was found in ${className}.`);
			}
			for (const { part, ...edit } of edits) {
				code.push({ path: (part === 'h' ? h : mm).path, ...edit });
			}
		}
		if (code.length === 0 || code.some(edit => edit.start === undefined)) {
			throw new Error(`No place for the ${m.kind} was found in ${className}.`);
		}
		const { owner, spec: element } = codeconn.connectionElement(doc, m.kind, { source: m.source, controller: m.controller, name: m.name, event: m.event, collection: m.collection });
		const docEdits = codeconn.addConnectionEdits(doc, owner, element);
		if (!(await host.applyAll(docEdits, code, version, found.files))) {
			throw new Error('The file changed while it was edited. Try again.');
		}
		return true;
	}

	async function runValidate() {
		if (!host.validate) {
			throw new Error('Validation is not available here.');
		}
		host.post({ type: 'rendering', text: 'Validating...' });
		try {
			const issues = await host.validate(doc.text);
			host.post({ type: 'issues', issues: issues.map(i => ({ severity: i.severity, message: i.message, objects: i.objects })) });
		} finally {
			host.post({ type: 'rendering', text: '' });
		}
	}

	let disposed = false;
	let lastRender, pending;
	const renderOptions = message => ({
		dark: message.dark, deviceId: message.device,
		orientation: message.landscape === undefined ? undefined : message.landscape ? 'landscape' : 'portrait',
	});
	async function renderScenes(options) {
		if (!host.render) {
			throw new Error('Rendering is not available here.');
		}
		const ticket = pending = {};
		lastRender = undefined;
		host.post({ type: 'rendering', text: 'Rendering...' });
		const renderedVersion = version;
		try {
			const result = await host.render({ text: doc.text, ...options });
			if (disposed || ticket !== pending || renderedVersion !== host.getVersion()) return;
			const frames = Object.create(null);
			const owners = new Map();
			if (doc.kind === 'xib') {
				for (const scene of documentScenes(doc)) {
					const stack = [...scene.objects];
					while (stack.length) {
						const node = stack.pop();
						owners.set(node.id, scene.id);
						stack.push(...node.children);
					}
				}
			}
			for (const [id, scene] of Object.entries(result.scenes)) {
				if (scene.error) {
					host.showError(`${id}: ${scene.error}`);
					continue;
				}
				const own = Object.create(null);
				for (const [objectId, report] of Object.entries(scene.frames ?? {})) {
					if ((doc.objects.get(objectId)?.scene?.id ?? owners.get(objectId)) === id && report && Array.isArray(report.a) && report.a.length === 4 && report.a.every(Number.isFinite)) {
						own[objectId] = report;
						frames[objectId] = report;
					}
				}
				host.post({ type: 'rendered', scene: id, png: `data:image/png;base64,${scene.png.toString('base64')}`, size: scene.size, frames: Object.fromEntries(Object.entries(own).map(([k, v]) => [k, { a: v.a }])) });
			}
			lastRender = { version: renderedVersion, frames, options };
			return lastRender;
		} finally {
			if (!disposed && ticket === pending) {
				pending = undefined;
				host.post({ type: 'rendering', text: '' });
			}
		}
	}

	// Operations that make an object return { edits, id }; the page then selects it.
	const made = {
		changeTableMode: m => structure.changeTableMode(doc, m.id, m.mode),
		addScene: m => structure.addScene(doc, m.kind),
		addTopLevel: m => structure.addTopLevel(doc, m.kind),
		addMenuCommand: m => addMenuCommand(doc, m.id, m.field),
		addObject: m => structure.addObject(doc, m.parent, m.kind, { x: m.x, y: m.y }),
		embedInNavigation: m => structure.embedInNavigation(doc, m.id),
	};

	const operations = {
		deleteObject: m => structure.deleteObject(doc, m.id),
		duplicate: m => structure.duplicate(doc, m.id),
		reorder: m => structure.reorder(doc, m.id, m.direction),
		embed: m => structure.embed(doc, m.ids, m.kind),
		moveTo: m => structure.moveTo(doc, m.id, m.parent, m.index),
		addSegue: m => codeconn.addSegue(doc, m),
		setField: m => setField(doc, entryOf(m.id), m.field, m.value),
		setVariation: m => setVariation(doc, m.id, m.key, m.field, m.value),
		removeVariation: m => removeVariation(doc, m.id, m.key, m.field),
		setFrame: m => edit.setFrame(doc, m.id, m),
		setConstraint: m => edit.setConstraint(doc, m.id, m.field, m.value),
		removeConstraint: m => edit.removeConstraint(doc, m.id),
		removeConnection: m => edit.removeConnection(doc, m.id),
		setConnection: m => require('./lib/connection-fields').setConnection(doc, m.id, m.field, m.value),
		addRuntime: m => edit.addRuntime(doc, m.id, m.spec),
		setRuntime: m => edit.setRuntime(doc, m.id, m.index, m.spec),
		removeRuntime: m => edit.removeRuntime(doc, m.id, m.index),
		setInitial: m => edit.setInitial(doc, m.id, m.initial),
	};

	async function onMessage(raw) {
		if (disposed) return;
		const message = validate(raw);
		if (!message) {
			host.showError('Ignored a message the Storyboard editor does not understand.');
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
		documentChanged();
		if (!doc) {
			host.showError(`The file is not valid and was left as it is: ${error}`);
			return;
		}
		try {
			if (message.revision !== undefined && message.revision !== version) {
				throw new Error('The attributes have changed. Review the current values and try again.');
			}
			if (message.type === 'select') {
				selectedBar = message.bar ?? (selected === message.id ? selectedBar : {});
				selected = message.id;
				selectedConnection = message.connection;
				selectedConstraint = message.constraint;
				sendInspect();
			} else if (message.type === 'traits') {
				if (traits?.widthClass !== message.widthClass || traits?.heightClass !== message.heightClass) {
					traits = { widthClass: message.widthClass, heightClass: message.heightClass };
					sendDelta();
				}
			} else if (message.type === 'reveal') {
				const entry = entryOf(message.id);
				host.reveal(entry.el.s, entry.el.e);
			} else if (message.type === 'connect') {
				await connect(message);
			} else if (message.type === 'validate') {
				await runValidate();
			} else if (message.type === 'gotoCode') {
				const entry = entryOf(message.id);
				const owner = entry.scene?.controller ?? doc.topLevel.find(item => attr(item.el, 'placeholderIdentifier') === 'IBFilesOwner');
				if (owner?.reference || entry.reference) throw new Error('A storyboard reference has no local controller.');
				const className = attr((owner || entry).el, 'customClass');
				if (!className || !codeconn.validClass(className)) {
					throw new Error('This object has no valid custom class.');
				}
				await host.gotoCode?.(className, message.member);
			} else if (message.type === 'render') {
				await renderScenes(renderOptions(message));
			} else if (message.type === 'cancelRender') {
				lastRender = pending = undefined;
				host.post({ type: 'rendering', text: '' });
			} else if (message.type === 'updateFrames') {
				const options = renderOptions(message);
				const matches = lastRender?.version === version && Object.entries(options).every(([name, value]) =>
					(value === undefined && message.landscape === undefined) || lastRender.options[name] === value);
				const result = matches ? lastRender : await renderScenes(options);
				if (!result || result !== lastRender || result.version !== host.getVersion() || disposed) return;
				const { updateFrames } = require('./lib/frames');
				const { edits, changed } = updateFrames(doc, result.frames);
				if (changed.length === 0) {
					host.showInfo?.('The frames already match the simulator.');
				}
				await apply(edits);
			} else if (message.type === 'addConstraint') {
				const { edits, id } = structure.addConstraint(doc, message.spec);
				if (await apply(edits)) host.post({ type: 'focus', id, constraint: true });
			} else if (Object.hasOwn(made, message.type)) {
				const { edits, id } = made[message.type](message);
				if (await apply(edits)) host.post({ type: 'focus', id });
			} else {
				await apply(operations[message.type](message));
			}
		} catch (caught) {
			if (!disposed && selected && Object.hasOwn(operations, message.type)) {
				documentChanged();
				if (doc) sendInspect(message.type === 'setField' && message.id === selected ? message.field : true);
			}
			host.showError(caught.message);
		}
	}

	return {
		onMessage, documentChanged, refreshClasses, refreshAssets: () => refreshAssets(true),
		dispose() {
			disposed = true;
			loading?.abort.abort();
			classes.clear();
			loading = lastAssets = pending = lastRender = undefined;
		},
		get doc() { return doc; },
	};
}

module.exports = { createSession };
