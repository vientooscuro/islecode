'use strict';
// A copy of a document made for rendering on a simulator, in scratch only: custom classes become their UIKit superclass,
// outlets and actions (which would set properties the stock classes lack) are removed, and every view and scene controller
// gets an identifier the host app reads back. The user's file is never written.
const xml = require('./xml');
const { openDocument } = require('./model');

const CLASS_ATTRS = ['customClass', 'customModule', 'customModuleProvider'];
const CONNECTION_KINDS = new Set(['outlet', 'outletCollection', 'action']);

/** Identifier a controller is instantiated by: `rsc-` and the scene id. */
const sceneIdentifier = sceneId => `rsc-${sceneId}`;

function prepareForRender(text) {
	const doc = openDocument(text);
	const edits = [];
	for (const entry of doc.objects.values()) {
		const el = entry.el;
		if (entry.kind === 'view' || (doc.kind === 'xib' && entry.kind === 'controller' && !entry.parent)) {
			edits.push(...xml.setAttr(doc.xml, el, 'restorationIdentifier', `rsc_${entry.id}`));
		}
		if (entry.kind === 'controller' && entry.scene) {
			edits.push(...xml.setAttr(doc.xml, el, 'storyboardIdentifier', sceneIdentifier(entry.scene.id)));
		}
		const custom = xml.attr(el, 'customClass') !== undefined;
		for (const name of CLASS_ATTRS) {
			edits.push(...xml.removeAttr(doc.xml, el, name));
		}
		if (custom) {
			const holder = xml.child(el, 'userDefinedRuntimeAttributes');
			if (holder) {
				edits.push(...xml.removeElement(doc.xml, holder));
			}
		}
	}
	for (const connection of doc.connections.values()) {
		if (CONNECTION_KINDS.has(connection.kind)) {
			edits.push(...xml.removeElement(doc.xml, connection.el));
		}
	}
	return { text: xml.applyEdits(text, dedupe(edits)), doc };
}

// Two edits can name the same removal (an element under a removed runtime-attributes holder): keep the outer one.
function dedupe(edits) {
	const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
	const out = [];
	for (const edit of sorted) {
		const last = out.at(-1);
		if (last && edit.start < last.end && edit.end <= last.end && edit.text === '' && last.text === '') {
			continue;
		}
		out.push(edit);
	}
	return out;
}

module.exports = { prepareForRender, sceneIdentifier };
