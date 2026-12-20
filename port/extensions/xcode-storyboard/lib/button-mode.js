'use strict';
// A legacy UIButton has no configuration element. Its title, image and foreground color live on
// the normal state, while its font and background color belong to the button.
const xml = require('./xml');
const { insertSpec } = require('./scenes');
const { attr, elements } = xml;
const ref = node => node.attrs.some(a => ['id', 'ref', 'reference', 'source', 'destination', 'target'].includes(a.n));
const keyed = (el, key) => el && elements(el).some(node => attr(node, 'key') === key);
const present = (el, key) => el && (attr(el, key) !== undefined || keyed(el, key));
const conflict = key => {
	const name = key === 'attributedTitle' ? 'Title' : key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
	throw new Error(`Clear the conflicting ${name} before switching to Legacy.`);
};
const unsupported = key => {
	throw new Error(`Legacy buttons cannot preserve ${key}. Clear it before switching.`);
};

function configurationMode(el) {
	return elements(el).some(node => node.name === 'buttonConfiguration') ? 'configured' : 'legacy';
}

function configurationOf(button, background = false) {
	const key = background ? 'background' : 'configuration';
	const name = background ? 'backgroundConfiguration' : 'buttonConfiguration';
	const matches = elements(button).filter(node => node.name === name || attr(node, 'key') === key);
	const config = matches[0];
	if (attr(button, key) !== undefined || matches.length > 1 || (config &&
		(config.name !== name || attr(config, 'key') !== key || ref(config)))) throw new Error('The button has an ambiguous configuration.');
	return config;
}

function editConfigurationMode(doc, button, mode, addChild) {
	if (!['legacy', 'configured'].includes(mode)) throw new Error('Choose Legacy or Configured.');
	const config = configurationOf(button);
	if (mode === 'configured') {
		if (config) return [];
		return addChild(doc, button, { name: 'buttonConfiguration', attrs: [['key', 'configuration'], ['style', 'plain']] });
	}
	if (!config) return [];
	const states = elements(button).filter(node => attr(node, 'key') === 'normal');
	const state = states[0];
	if (states.length > 1 || (state && (state.name !== 'state' || ref(state)))) throw new Error('The normal state is ambiguous.');

	const edits = [];
	const contents = [];
	const appearance = [];
	const stateAttrs = [['key', 'normal']];
	const moved = new Set();
	const reserve = (target, key, value) => {
		const name = key === 'attributedTitle' ? 'title' : key;
		if (moved.has(name)) conflict(name);
		moved.add(name);
		if (name === 'title' && present(target, 'attributedTitle')) conflict(name);
		if (!present(target, name)) return true;
		if (!keyed(target, name)) {
			if (value !== undefined && value === attr(target, name)) return false;
			if (attr(target, name) === '') {
				if (value === undefined) edits.push(...xml.removeAttr(doc.xml, target, name));
				return true;
			}
		}
		conflict(name);
	};
	const transferAttribute = (key, value) => {
		if (!value || !reserve(state, key, value)) return;
		if (state) edits.push(...xml.setAttr(doc.xml, state, key, value));
		else stateAttrs.push([key, value]);
	};
	const transferElement = (node, key, onButton = false) => {
		reserve(onButton ? button : state, key);
		const pending = [node];
		while (pending.length) {
			const child = pending.pop();
			if (ref(child)) unsupported('a referenced value');
			pending.push(...elements(child));
		}
		const attrKey = node.attrs.find(a => a.n === 'key');
		const raw = doc.text.slice(node.s, attrKey.vs) + key + doc.text.slice(attrKey.ve, node.e);
		(onButton ? appearance : contents).push(raw);
	};
	const visit = (holder, background) => {
		for (const { n, v } of holder.attrs) {
			if (n === 'key') continue;
			if (n === 'image') transferAttribute(background ? 'backgroundImage' : 'image', v);
			else if (background) {
				if (['strokeWidth', 'strokeOutset', 'cornerRadius'].includes(n) && Number(v) === 0) continue;
				if (n === 'imageContentMode' && v === 'scaleToFill') continue;
				unsupported(n);
			} else if (n === 'title') transferAttribute(n, v);
			else if (n === 'style' && ['plain', 'gray', 'tinted', 'filled'].includes(v)) continue;
			else if (n === 'subtitle' && !v) continue;
			else if (['imagePadding', 'titlePadding'].includes(n) && Number(v) === 0) continue;
			else if (!Object.hasOwn(DEFAULTS, n) || DEFAULTS[n] !== v) unsupported(n);
		}
		const names = new Set();
		for (const node of holder.kids) {
			if (node.t === 't' && !doc.text.slice(node.s, node.e).trim()) continue;
			if (node.t !== 'e' || ref(node)) unsupported('additional metadata');
			const key = attr(node, 'key');
			if (names.has(key)) unsupported('duplicate values');
			names.add(key);
			if (node.name === 'imageReference' && key === 'image') transferElement(node, background ? 'backgroundImage' : 'image');
			else if (node.name === 'color' && key === (background ? 'backgroundColor' : 'baseBackgroundColor')) transferElement(node, 'backgroundColor', true);
			else if (background) unsupported(key ?? node.name);
			else if (node.name === 'backgroundConfiguration' && key === 'background') visit(node, true);
			else if (node.name === 'preferredSymbolConfiguration' && key === 'preferredSymbolConfigurationForImage') transferElement(node, 'preferredSymbolConfiguration');
			else if (node.name === 'string' && key === 'title') transferElement(node, key);
			else if (node.name === 'attributedString' && key === 'attributedTitle') transferElement(node, key);
			else if (node.name === 'fontDescription' && key === 'titleFontDescription') transferElement(node, 'fontDescription', true);
			else if (node.name === 'color' && key === 'baseForegroundColor') transferElement(node, 'titleColor');
			else unsupported(key ?? node.name);
		}
	};
	visit(config, false);

	const indent = xml.indentOf(doc.text, config) ?? '';
	const eol = xml.eolOf(doc.text);
	const inner = (state ? xml.indentOf(doc.text, state) ?? '' : indent) + '    ';
	const raw = contents.map(value => inner + value).join(eol);
	if (!state && (contents.length || stateAttrs.length > 1)) {
		const tag = xml.render({ name: 'state', attrs: stateAttrs }, '');
		appearance.push(raw ? tag.slice(0, -2) + '>' + eol + raw + eol + indent + '</state>' : tag);
	} else if (state && raw) edits.push(...insertSpec(doc, state, raw));
	if (appearance.length) edits.push({ start: config.s, end: config.e, text: appearance.join(eol + indent) });
	else edits.push(...xml.removeElement(doc.xml, config));
	return edits;
}

const DEFAULTS = { showsActivityIndicator: 'NO', buttonSize: 'medium', cornerStyle: 'dynamic', imagePlacement: 'leading', titleAlignment: 'automatic' };
module.exports = { configurationMode, configurationOf, editConfigurationMode };
