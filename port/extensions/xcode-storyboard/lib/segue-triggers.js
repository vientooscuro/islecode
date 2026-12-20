'use strict';
// Peek & Pop belongs to the action segue. ibtool needs two nested segues even when
// both inherit. A custom commit has its own target and presentation settings.
const xml = require('./xml');
const { newId } = require('./format');
const { insertSpec } = require('./scenes');
const { attr, elements } = xml;
const inherited = { commit: 'parent', preview: 'commit' };
const childOf = (c, key) => xml.childrenNamed(c.el, 'segue').find(node => attr(node, 'key') === key);
const plain = (doc, node, keys) => node.attrs.every(a => keys.includes(a.n)) &&
	node.kids.every(k => k.t === 'e' || k.t === 't' && !doc.text.slice(k.s, k.e).trim());

function triggerState(c, duplicates) {
	const children = elements(c.el).filter(node => Object.hasOwn(inherited, attr(node, 'key')));
	if (!children.length) return { enabled: false };
	const commit = childOf(c, 'commit');
	const preview = childOf(c, 'preview');
	if (children.length !== 2 || !commit || !preview || children.some(node => !attr(node, 'id') || duplicates.has(attr(node, 'id')))) return;
	if (attr(preview, 'inheritsFrom') !== 'commit') return;
	const mode = attr(commit, 'inheritsFrom');
	if (mode !== undefined && mode !== 'parent') return;
	if (!mode && (!attr(commit, 'kind') || !attr(commit, 'destination'))) return;
	return { enabled: true, custom: !mode };
}

function commitConnection(c) {
	const el = childOf(c, 'commit');
	return { el, owner: c.owner, segueKind: attr(el, 'kind'), destination: attr(el, 'destination') };
}

function inheritedSpec(key, id) {
	return { name: 'segue', attrs: [['key', key], ['inheritsFrom', inherited[key]], ['id', id]] };
}

function checkPlaceholder(doc, node) {
	if (elements(node).length || !plain(doc, node, ['key', 'inheritsFrom', 'id'])) {
		throw new Error('This inherited segue contains extra data. Edit it in Source to keep that data.');
	}
}

function togglePreview(doc, c, enabled, nestedIds) {
	if (enabled) {
		const used = new Set([...doc.ids, ...doc.connections.keys(), ...doc.constraints.keys(), ...nestedIds]);
		const indent = (xml.indentOf(doc.text, c.el) ?? '') + '    ';
		const eol = xml.eolOf(doc.text);
		const pair = Object.keys(inherited).map(key => xml.render(inheritedSpec(key, newId(used)), indent, eol));
		return insertSpec(doc, c.el, pair.join(eol));
	}
	if (attr(childOf(c, 'commit'), 'inheritsFrom') !== 'parent') {
		throw new Error('Reset the custom Commit to Same as Action before disabling Preview & Commit.');
	}
	return Object.keys(inherited).flatMap(key => {
		const node = childOf(c, key);
		checkPlaceholder(doc, node);
		return xml.removeElement(doc.xml, node);
	});
}

function changeCommitMode(doc, c, mode) {
	const node = childOf(c, 'commit');
	const id = attr(node, 'id');
	let spec;
	if (mode === 'custom') {
		checkPlaceholder(doc, node);
		spec = { name: 'segue', attrs: [['key', 'commit'], ['destination', c.destination], ['kind', 'show'], ['id', id]] };
	} else {
		const keys = ['key', 'destination', 'kind', 'identifier', 'id', 'customClass', 'customModule', 'customModuleProvider',
			'modalTransitionStyle', 'modalPresentationStyle', 'popoverAnchorView', 'popoverAnchorBarButtonItem', 'splitViewControllerTargetIndex'];
		if (xml.child(node, 'popoverPassthroughViews')) throw new Error('Remove the Commit passthrough views before resetting Commit.');
		if (!plain(doc, node, keys) || elements(node).some(kid => kid.name !== 'popoverArrowDirection' ||
			elements(kid).length || !plain(doc, kid, ['key', 'up', 'down', 'left', 'right']))) {
			throw new Error('This Commit contains extra data. Edit it in Source to keep that data.');
		}
		spec = inheritedSpec('commit', id);
	}
	return [{ start: node.s, end: node.e, text: xml.render(spec, '') }];
}

module.exports = { triggerState, commitConnection, togglePreview, changeCommitMode };
