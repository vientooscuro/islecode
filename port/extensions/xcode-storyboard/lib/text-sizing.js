'use strict';
const { attr, removeAttr, setAttr } = require('./xml');

// IB can read documents with both limits or a disabled, dormant limit. The scale wins when active.
function autoshrinkMode(el) {
	if (attr(el, 'adjustsFontSizeToFit') === 'NO') return 'fixed';
	if (Number(attr(el, 'minimumScaleFactor')) > 0) return 'minimumScale';
	return Number(attr(el, 'minimumFontSize')) > 0 ? 'minimumSize' : 'fixed';
}

function labelFields(el, fields, tv) {
	const mode = autoshrinkMode(el);
	return fields.flatMap(field => {
		if (field.limitMode && field.limitMode !== mode) return [];
		if (field.tvOnly && !tv) return [];
		// Keep a legacy tvOS value readable, but never offer the unavailable minimumFontSize API on new labels.
		if (tv && field.id === 'autoshrink' && mode !== 'minimumSize') {
			return [{ ...field, values: field.values.filter(value => value !== 'minimumSize') }];
		}
		return [field];
	});
}

function editAutoshrink(doc, el, field, value) {
	const mode = field.limitMode ?? value;
	const current = autoshrinkMode(el);
	const remove = key => removeAttr(doc.xml, el, key);
	if (mode === 'fixed') {
		const edits = [...remove('minimumFontSize'), ...remove('minimumScaleFactor')];
		if (current !== 'fixed') edits.push(...setAttr(doc.xml, el, 'adjustsFontSizeToFit', 'NO'));
		return edits;
	}
	if (mode !== 'minimumScale' && mode !== 'minimumSize') throw new Error('Choose an autoshrink mode.');
	const scale = mode === 'minimumScale';
	const key = scale ? 'minimumScaleFactor' : 'minimumFontSize';
	const edits = remove(scale ? 'minimumFontSize' : 'minimumScaleFactor');
	if (current !== mode) {
		edits.push(...remove('adjustsFontSizeToFit'), ...setAttr(doc.xml, el, key, scale ? '0.5' : '9'));
	} else if (field.limitMode && Number(attr(el, key)) !== Number(value)) {
		edits.push(...setAttr(doc.xml, el, key, value));
	}
	return edits;
}

module.exports = { autoshrinkMode, labelFields, editAutoshrink };
