'use strict';
const { attr, elements, removeElement, render, setAttr, textOf } = require('./xml');

// Interface Builder serializes HTML-style tokens, including the spelling of its prefix and suffix tokens.
const CONTENT_TYPES = {
	'': 'Unspecified',
	name: 'Name', 'honorifix-prefix': 'Name Prefix', 'given-name': 'Given Name', 'additional-name': 'Middle Name',
	'family-name': 'Family Name', 'honorifix-suffix': 'Name Suffix', nickname: 'Nickname',
	'organization-title': 'Job Title', organization: 'Organization Name', location: 'Location',
	'street-address': 'Full Street Address', 'address-line1': 'Street Address Line 1', 'address-line2': 'Street Address Line 2',
	'address-level2': 'City', 'address-level1': 'State', 'address-level1+2': 'City and State', 'address-level3': 'Sublocality',
	'country-name': 'Country Name', 'postal-code': 'Postal Code', tel: 'Telephone Number', email: 'Email Address', url: 'URL',
	username: 'Username', password: 'Password', 'new-password': 'New Password', 'one-time-code': 'One Time Code',
	bday: 'Birthday', 'bday-day': 'Birthday Day', 'bday-month': 'Birthday Month', 'bday-year': 'Birthday Year',
	'shipment-tracking-number': 'Shipment Tracking Number', 'flight-number': 'Flight Number', 'date-time': 'Date Time',
	'cc-number': 'Credit Card Number', 'cc-name': 'Credit Card Name', 'cc-given-name': 'Credit Card Given Name',
	'cc-additional-name': 'Credit Card Middle Name', 'cc-family-name': 'Credit Card Family Name', 'cc-type': 'Credit Card Type',
	'cc-exp': 'Credit Card Expiration', 'cc-exp-month': 'Credit Card Expiration Month',
	'cc-exp-year': 'Credit Card Expiration Year', 'cc-csc': 'Credit Card Security Code',
};

function inputFields(el, fields, hasReference) {
	const candidates = elements(el).filter(node => attr(node, 'key') === 'textInputTraits' ||
		(node.name === 'textInputTraits' && attr(node, 'key') === undefined));
	const holder = candidates[0];
	if (attr(el, 'textInputTraits') !== undefined || candidates.length > 1 ||
		(holder && (holder.name !== 'textInputTraits' || hasReference(holder)))) return [];
	const current = holder && attr(holder, 'textContentType');
	const rules = el.name === 'textField' || passwordNodes(holder).length;
	return fields.flatMap(field => {
		if (field.id === 'textContentType' && current && !Object.hasOwn(CONTENT_TYPES, current)) {
			return [{ ...field, values: [...field.values, current], labels: { ...field.labels, [current]: current } }];
		}
		return field.id === 'passwordRules' && !rules ? [] : [field];
	});
}

function decodedInput(key, raw) {
	if (key === 'keyboardType') {
		if (raw === 'alphabet' || raw === 'ASCIICapable') return 'asciiCapable';
		if (raw === 'ASCIICapableNumberPad') return 'asciiCapableNumberPad';
	}
	return key === 'keyboardAppearance' && raw === 'alert' ? 'dark' : raw;
}

function encodedInput(key, value) {
	if (key === 'keyboardType') {
		if (value === 'asciiCapable') return 'alphabet';
		if (value === 'asciiCapableNumberPad') return 'ASCIICapableNumberPad';
	}
	return key === 'keyboardAppearance' && value === 'dark' ? 'alert' : value;
}

const passwordNodes = holder => holder ? elements(holder).filter(node => attr(node, 'key') === 'passwordRules') : [];
const descriptor = 'passwordRulesDescriptor';
function readPasswordRules(doc, holder) {
	const node = passwordNodes(holder)[0];
	if (!node) return '';
	return node.name === 'string' ? textOf(doc.xml, node) : attr(node, descriptor) ?? '';
}

function canEditRules(node, clearing) {
	if (node.name === 'string') return node.attrs.length === 1 && node.kids.every(k => k.t === 't');
	if (node.name !== 'passwordRules' || node.kids.length) return false;
	if (clearing) return node.attrs.every(a => a.n === 'key' || a.n === descriptor);
	return !node.attrs.some(a => ['id', 'ref', 'reference', 'source', 'target', 'destination'].includes(a.n));
}

// A keyed string survives --write but IB expects a password rules object when it accesses the descriptor.
function editPasswordRules(doc, holder, value, addChild) {
	const matches = passwordNodes(holder);
	const node = matches[0];
	if (value && !node && (!holder || (attr(holder, 'secureTextEntry') !== 'YES' && attr(holder, 'textContentType') !== 'new-password'))) {
		throw new Error('Choose New Password or enable Secure Entry before setting Password Rules.');
	}
	if (!holder) return [];
	if (attr(holder, 'passwordRules') !== undefined || matches.length > 1 || (node && !canEditRules(node, !value))) {
		throw new Error('Password Rules contains references, duplicate values or additional metadata.');
	}
	if (!value) return node ? removeElement(doc.xml, node) : [];
	if (node?.name === 'passwordRules') return attr(node, descriptor) === value ? [] : setAttr(doc.xml, node, descriptor, value);
	const spec = { name: 'passwordRules', attrs: [['key', 'passwordRules'], [descriptor, value]] };
	return node ? [{ start: node.s, end: node.e, text: render(spec, '') }] : addChild(doc, holder, spec);
}

module.exports = { CONTENT_TYPES, inputFields, decodedInput, encodedInput, readPasswordRules, editPasswordRules };
