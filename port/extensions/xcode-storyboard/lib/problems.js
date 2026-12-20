'use strict';
// Problems for the Problems view: what the document itself shows to be broken, and what ibtool reported, each placed on the
// element it concerns.
const { brokenConnections } = require('./model');
const { connectionLabel, constraintLabel } = require('./outline');

const SEVERITY = { error: 0, warning: 1, notice: 2 };

/** Connections to objects that are gone and constraints with a missing item. `start`/`end` are offsets in the text. */
function structuralProblems(doc) {
	return brokenConnections(doc).map(item => item.connection
		? { severity: 'error', message: `The connection "${connectionLabel(doc, item.connection)}" points at an object that is not in this document.`, start: item.connection.el.s, end: item.connection.el.e, id: item.connection.id }
		: { severity: 'error', message: `The constraint "${constraintLabel(doc, item.constraint)}" names a view that is not in this document.`, start: item.constraint.el.s, end: item.constraint.el.e, id: item.constraint.id });
}

/** Class-backed connections whose property or action is gone: `lookup(className)` returns the class's text or undefined. */
function codeProblems(doc, lookup, codeconn) {
	const out = [];
	for (const connection of doc.connections.values()) {
		const isOutletKind = connection.kind === 'outlet' || connection.kind === 'outletCollection';
		const controller = isOutletKind ? connection.owner : doc.objects.get(connection.destination);
		if (!controller) {
			continue;
		}
		const custom = controller.el.attrs.find(a => a.n === 'customClass')?.v;
		const isOutlet = connection.kind === 'outlet' || connection.kind === 'outletCollection';
		if (!custom || !(isOutlet || connection.kind === 'action') || controller.kind !== 'controller') {
			continue;
		}
		const name = isOutlet ? connection.property : connection.selector;
		if (!codeconn.validClass(custom) || !(isOutlet ? codeconn.validIdent(name) : codeconn.validSelector(name))) {
			out.push({ severity: 'warning', message: `The name "${String(name ?? custom).slice(0, 40)}" is not a valid name; it was not looked up in code.`, start: connection.el.s, end: connection.el.e, id: connection.id });
			continue;
		}
		const text = lookup(custom);
		if (text === undefined) {
			continue;
		}
		const present = isOutlet ? codeconn.hasMember(text, custom, connection.property) : codeconn.hasAction(text, connection.selector ?? '');
		if (!present) {
			out.push({ severity: 'warning', message: `${isOutlet ? `The outlet "${connection.property}"` : `The action "${connection.selector}"`} is not declared in ${custom}.`, start: connection.el.s, end: connection.el.e, id: connection.id });
		}
	}
	return out;
}

/** ibtool's issues placed on the first object each names (the document root when it names none). */
function issuesToProblems(doc, issues) {
	return issues.map(issue => {
		const entry = issue.objects.map(id => doc.objects.get(id) ?? doc.connections.get(id) ?? doc.constraints.get(id)).find(Boolean);
		const el = entry?.el ?? doc.root;
		return { severity: issue.severity, message: issue.message, start: el.s, end: el.oe, id: entry?.id, objects: issue.objects };
	}).sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
}

module.exports = { structuralProblems, codeProblems, issuesToProblems };
