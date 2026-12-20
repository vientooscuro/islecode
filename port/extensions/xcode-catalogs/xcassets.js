// The Asset Catalog model for image sets, app icons and color sets: what the page shows and the text edits an operation
// makes to Contents.json (no vscode API, test/xcassets.test.ts). As with string catalogs, an edit replaces only its own text.
const { parse, valueOf, find, detectFormat, serialize, replaceNode, insertMember, insertItem, removeMember, JsonError } = require('./json');

class AssetError extends Error {}

const KINDS = new Set(['imageset', 'appiconset', 'colorset']);
const FILE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'pdf', 'svg', 'heic', 'heif', 'gif', 'tiff', 'tif', 'webp', 'avif']);
const XCODE = { eol: '\n', indent: '  ', sep: ' : ', empty: 'xcode' };
const info = { author: 'xcode', version: 1 };

/** The kind of the set a Contents.json belongs to, from its folder; undefined for any other file. */
function assetKind(path) {
	const match = /\.(imageset|appiconset|colorset)[/\\]Contents\.json$/.exec(path);
	return match?.[1];
}

function open(text, kind) {
	if (!KINDS.has(kind)) {
		throw new AssetError('Not an asset set');
	}
	const root = parse(text);
	const listName = kind === 'colorset' ? 'colors' : 'images';
	const list = find(root, listName)?.member.v;
	if (root.t !== 'o' || (list && list.t !== 'a')) {
		throw new AssetError('Not an asset set: Contents.json has an unexpected shape');
	}
	return { text, root, kind, listName, list, fmt: detectFormat(text, root) };
}

const get = (node, key) => find(node, key)?.member.v;

function tagsOf(appearances) {
	if (!Array.isArray(appearances)) {
		return [];
	}
	return appearances.map(item => (item?.appearance === 'luminosity' ? String(item.value) : item?.appearance === 'contrast' ? String(item.value) : `${item?.appearance}:${item?.value}`));
}

function appearancesOf(tags) {
	return tags.map(tag => (tag === 'high' ? { appearance: 'contrast', value: 'high' } : { appearance: 'luminosity', value: tag }));
}

function component(value) {
	if (typeof value === 'number') {
		return value;
	}
	if (typeof value !== 'string') {
		return undefined;
	}
	const number = /^0x[0-9a-f]+$/i.test(value) ? parseInt(value, 16) / 255 : Number.parseFloat(value);
	return Number.isFinite(number) ? number : undefined;
}

const byte = value => Math.round(Math.min(1, Math.max(0, value)) * 255);
const hex2 = value => byte(value).toString(16).toUpperCase().padStart(2, '0');

function colorView(item, i) {
	const view = { i, ap: tagsOf(item.appearances), idiom: item.idiom };
	const color = item.color;
	if (color && typeof color === 'object') {
		if (color.reference) {
			view.ref = String(color.reference);
		}
		view.space = color['color-space'];
		const comps = {};
		for (const [name, raw] of Object.entries(color.components ?? {})) {
			const number = component(raw);
			if (number !== undefined) {
				comps[name] = number;
			}
		}
		if (Object.keys(comps).length) {
			view.comps = comps;
			const { red, green, blue, white, alpha = 1 } = comps;
			const channels = white === undefined ? [red, green, blue] : [white, white, white];
			if (channels.every(value => value !== undefined)) {
				view.hex = `#${channels.map(hex2).join('')}${alpha < 1 ? hex2(alpha) : ''}`;
			}
		}
	}
	return view;
}

function viewOf(doc) {
	const items = doc.list ? doc.list.m.map(node => valueOf(doc.text, node)) : [];
	if (doc.kind === 'colorset') {
		return { kind: doc.kind, colors: items.map((item, i) => colorView(item, i)) };
	}
	const properties = get(doc.root, 'properties');
	const props = properties?.t === 'o' ? valueOf(doc.text, properties) : {};
	return {
		kind: doc.kind,
		images: items.map((item, i) => ({ i, filename: item.filename, idiom: item.idiom, scale: item.scale, size: item.size, platform: item.platform, ap: tagsOf(item.appearances) })),
		template: props['template-rendering-intent'] ?? 'default',
		vector: props['preserves-vector-representation'] === true,
	};
}

function itemNode(doc, index) {
	const node = doc.list?.m[index];
	if (node?.t !== 'o') {
		throw new AssetError('There is no such slot');
	}
	return node;
}

function setMember(doc, object, key, value) {
	const found = find(object, key);
	return found ? replaceNode(doc.text, doc.fmt, found.member.v, value) : insertMember(doc.text, doc.fmt, object, key, value);
}

function removeKey(doc, object, key) {
	const found = find(object, key);
	return found ? [removeMember(doc.text, doc.fmt, object, found.index)] : [];
}

function addItem(doc, item) {
	return [doc.list ? insertItem(doc.text, doc.fmt, doc.list, item) : insertMember(doc.text, doc.fmt, doc.root, doc.listName, [item])];
}

function formatComponent(existing, value) {
	return existing.startsWith('0x') ? `0x${hex2(value)}` : value.toFixed(3);
}

const operations = {
	addSlot(doc, { idiom, scale, size, platform, ap }) {
		const item = { idiom, scale, size, platform };
		if (ap?.length) {
			item.appearances = appearancesOf(ap);
		}
		return addItem(doc, item);
	},
	removeSlot(doc, { index }) {
		itemNode(doc, index);
		return [removeMember(doc.text, doc.fmt, doc.list, index)];
	},
	setFile(doc, { index, filename }) {
		return [setMember(doc, itemNode(doc, index), 'filename', filename)];
	},
	clearFile(doc, { index }) {
		return removeKey(doc, itemNode(doc, index), 'filename');
	},
	setProp(doc, { name, value }) {
		const remove = value === false || value === 'default';
		const properties = get(doc.root, 'properties');
		if (properties?.t === 'o') {
			if (!remove) {
				return [setMember(doc, properties, name, value)];
			}
			const found = find(properties, name);
			if (!found) {
				return [];
			}
			return properties.m.length === 1 ? removeKey(doc, doc.root, 'properties') : [removeMember(doc.text, doc.fmt, properties, found.index)];
		}
		return remove ? [] : [insertMember(doc.text, doc.fmt, doc.root, 'properties', { [name]: value })];
	},
	setColor(doc, { index, space, comps }) {
		const item = itemNode(doc, index);
		const color = get(item, 'color');
		const components = get(color, 'components');
		const next = {};
		const names = Object.keys(comps);
		const sameNames = components?.t === 'o' && components.m.length === names.length && names.every(name => find(components, name));
		const existing = name => (sameNames ? valueOf(doc.text, find(components, name).member.v) : '');
		for (const name of names) {
			next[name] = name === 'alpha' ? comps[name].toFixed(3) : formatComponent(String(existing(name)), comps[name]);
		}
		if (color?.t !== 'o' || !sameNames) {
			return [setMember(doc, item, 'color', { 'color-space': space, components: next })];
		}
		const edits = [];
		const spaceNode = get(color, 'color-space');
		if (!spaceNode) {
			edits.push(insertMember(doc.text, doc.fmt, color, 'color-space', space));
		} else if (valueOf(doc.text, spaceNode) !== space) {
			edits.push(replaceNode(doc.text, doc.fmt, spaceNode, space));
		}
		for (const name of names) {
			const node = find(components, name).member.v;
			if (valueOf(doc.text, node) !== next[name]) {
				edits.push(replaceNode(doc.text, doc.fmt, node, next[name]));
			}
		}
		return edits;
	},
	addColor(doc, { ap }) {
		const first = doc.list?.m[0];
		const sample = first?.t === 'o' && get(first, 'color') ? valueOf(doc.text, get(first, 'color')) : undefined;
		const item = { idiom: 'universal', color: sample?.components ? { 'color-space': sample['color-space'], components: sample.components } : undefined };
		if (ap?.length) {
			item.appearances = appearancesOf(ap);
		}
		return addItem(doc, item);
	},
	removeColor(doc, { index }) {
		itemNode(doc, index);
		return [removeMember(doc.text, doc.fmt, doc.list, index)];
	},
};

/** Contents.json of a new asset, as Xcode writes it. */
function newContents(kind) {
	const scale = value => ({ idiom: 'universal', scale: value });
	const content = {
		imageset: { images: [scale('1x'), scale('2x'), scale('3x')], info },
		appiconset: { images: [{ idiom: 'universal', platform: 'ios', size: '1024x1024' }], info },
		colorset: { colors: [{ idiom: 'universal' }], info },
	}[kind];
	return `${serialize(content, XCODE, '')}\n`;
}

/** Why `name` cannot name a new asset next to the folder names in `taken`, or undefined. */
function assetNameError(name, taken, kind) {
	if (typeof name !== 'string' || !name.trim()) {
		return 'Enter a name.';
	}
	if (name !== name.trim() || name.length > 100 || name.startsWith('.') || /[/\\:\u0000-\u001f]/.test(name)) {
		return 'The name cannot start with a dot, have spaces at its ends, or contain / \\ : or control characters.';
	}
	const lower = name.toLowerCase();
	if (taken.some(item => item.toLowerCase() === lower || (kind && item.toLowerCase() === `${lower}.${kind}`))) {
		return 'An asset with this name already exists.';
	}
	return undefined;
}

/** A file name that is one path segment with an image extension, else undefined. */
function safeFileName(name) {
	if (typeof name !== 'string' || name.length < 3 || name.length > 255 || /[/\\\u0000-\u001f]/.test(name) || name.startsWith('.') || name.toLowerCase() === 'contents.json') {
		return undefined;
	}
	const dot = name.lastIndexOf('.');
	return dot > 0 && FILE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? name : undefined;
}

/** `name` or `name 2.ext`, `name 3.ext` ... the first not in `taken` (compared without case, as macOS volumes do). */
function uniqueName(taken, name) {
	const lower = new Set([...taken].map(item => item.toLowerCase()));
	if (!lower.has(name.toLowerCase())) {
		return name;
	}
	const dot = name.lastIndexOf('.');
	for (let n = 2; ; n++) {
		const candidate = `${name.slice(0, dot)} ${n}${name.slice(dot)}`;
		if (!lower.has(candidate.toLowerCase())) {
			return candidate;
		}
	}
}

module.exports = { assetNameError, assetKind, open, viewOf, operations, newContents, safeFileName, uniqueName, AssetError, JsonError, FILE_EXTENSIONS };
