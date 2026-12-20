'use strict';
// One loader per Storyboard editor. Only requested names and their display values cross
// the webview boundary, never workspace paths, arbitrary URLs or catalog metadata.
const { indexAssets, imageName } = require('./asset-index');
const { SYSTEM_COLORS, isSystemColor } = require('./colors');

const empty = () => ({ images: [], colors: [] });

function requested(values, limit) {
	const names = new Set();
	if (!Array.isArray(values) && !(values instanceof Set)) return names;
	let seen = 0;
	for (const name of values) {
		if (++seen > 512 || names.size >= limit) break;
		if (typeof name !== 'string' || !name || name.length > 512 || /[\\:\x00-\x1f]/.test(name)) continue;
		if (name.split('/').every(part => part && part !== '.' && part !== '..')) names.add(name);
	}
	return names;
}

function component(value) {
	if (typeof value === 'string') {
		if (value.length > 32) return;
		if (/^0x[0-9a-f]{1,2}$/i.test(value)) return Number(value) / 255;
		if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return;
		value = Number(value);
	}
	if (typeof value === 'number' && value >= 0 && value <= 1) return value;
}

function rgba(color, dark) {
	if (typeof color?.reference === 'string' && isSystemColor(color.reference)) {
		return SYSTEM_COLORS[color.reference][dark ? 1 : 0];
	}
	const c = color?.components;
	if (!c) return;
	const rgb = c.white === undefined ? [c.red, c.green, c.blue] : [c.white, c.white, c.white];
	const channels = [...rgb, c.alpha ?? 1].map(component);
	return channels.every(value => value !== undefined) ? channels : undefined;
}

// Keep only display properties. A large catalog can contain arbitrary extra metadata.
function prepare(slots, kind) {
	if (!Array.isArray(slots) || slots.length > 64) return [];
	const variants = [];
	for (const slot of slots) {
		if (!slot || (slot.platform && slot.platform !== 'ios')) continue;
		const idiom = ['universal', 'iphone', 'ipad'].indexOf(slot.idiom ?? 'universal');
		if (idiom < 0) continue;
		const tags = slot.appearances ?? [];
		if (!Array.isArray(tags) || tags.length > 1) continue;
		if (tags.length && (tags[0]?.appearance !== 'luminosity' || !['light', 'dark'].includes(tags[0].value))) continue;
		const density = ['1x', '2x', '3x'].indexOf(slot.scale ?? '1x') + 1;
		if (!density) continue;
		const row = { appearance: tags[0]?.value, idiom, density };
		if (kind === 'images') {
			if (!imageName(slot.filename)) continue;
			row.filename = slot.filename;
		} else {
			row.light = rgba(slot.color, false);
			row.dark = rgba(slot.color, true);
			if (!row.light) continue;
		}
		variants.push(row);
	}
	return variants;
}

const same = (a, b) => Array.isArray(a) ? a.every((value, i) => value === b[i]) : a === b;

async function resolve(index, entry, kind, scale) {
	entry.prepared ??= entry.slots ? prepare(entry.slots, kind) : index.contents(entry.dir).then(meta => prepare(meta?.[kind], kind));
	const slots = await entry.prepared;
	// Prefer explicit appearance, then universal iOS artwork, then the closest scale.
	// On equal distance, downsampling a larger image gives the sharper result.
	const rank = slot => (slot.appearance ? 0 : 1000) + slot.idiom * 100 + Math.abs(scale - slot.density) * 10 - slot.density;
	async function variant(theme) {
		let chosen;
		for (const slot of slots.filter(slot => !slot.appearance || slot.appearance === theme).sort((a, b) => rank(a) - rank(b))) {
			if (chosen && chosen.rank !== rank(slot)) break;
			const value = kind === 'images' ? await index.image(entry.dir, slot.filename) : slot[theme];
			if (!value) continue;
			if (chosen && !same(chosen.value, value)) throw new Error('Ambiguous asset variant');
			chosen = { value, density: slot.density, rank: rank(slot) };
		}
		return chosen;
	}
	const regular = await variant('light');
	const night = await variant('dark');
	const light = regular ?? night;
	if (!light) return;
	const result = { light: light.value };
	if (kind === 'images') result.scale = light.density;
	if (night && (!same(night.value, light.value) || night.density !== light.density)) {
		result.dark = night.value;
		if (kind === 'images') result.darkScale = night.density;
	}
	return result;
}

function createAssetLoader({ root, document, isTrusted } = {}) {
	let generation;
	let disposed = false;
	const invalidate = () => { generation = undefined; };
	const trusted = () => !disposed && typeof isTrusted === 'function' && isTrusted() === true;

	async function load(request) {
		if (!trusted()) {
			invalidate();
			return empty();
		}
		const images = requested(request?.images, 48);
		const colors = requested(request?.colors, 128);
		if (!images.size && !colors.size) return empty();
		const scale = [1, 2, 3].includes(request.scale) ? request.scale : 2;
		const state = generation ??= {};
		const current = () => generation === state && trusted();
		state.index ??= indexAssets(root, document, current).catch(() => undefined);
		const index = await state.index;
		if (!index || !current()) return empty();
		const result = empty();
		let remaining = 8 * 1024 * 1024;
		for (const [kind, names] of [['images', images], ['colors', colors]]) {
			for (const name of names) {
				if (!current()) return empty();
				const entry = index[kind].get(name.normalize());
				if (!entry) continue;
				const density = kind === 'images' ? scale : 1;
				entry.variants ??= [];
				entry.variants[density] ??= resolve(index, entry, kind, density).catch(() => undefined);
				const value = await entry.variants[density];
				if (!value) continue;
				if (kind === 'images') {
					const bytes = value.light.length + (value.dark?.length ?? 0);
					if (bytes > remaining) continue;
					remaining -= bytes;
				}
				result[kind].push({ name, ...value });
			}
		}
		return current() ? result : empty();
	}

	return { load, invalidate, dispose() { disposed = true; invalidate(); } };
}

module.exports = { createAssetLoader };
