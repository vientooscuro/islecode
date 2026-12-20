'use strict';
// WKWebViewConfiguration uses different XML names from UITextView, including the plural
// dataDetectorTypes element. Explicitly choosing no media is distinct from the platform default.
const xml = require('./xml');
const { attr, elements } = xml;
const config = ['wkWebViewConfiguration', 'configuration'];
const media = ['audio', 'video'];
const detectors = ['phoneNumber', 'link', 'address', 'calendarEvent', 'trackingNumber', 'flightNumber', 'lookupSuggestion'];
const mediaPath = [config, ['audiovisualMediaTypes', 'mediaTypesRequiringUserActionForPlayback']];
const detectorPath = [config, ['dataDetectorTypes', 'dataDetectorTypes']];

function readWebMask(holder, field) {
	const checked = name => holder && (attr(holder, name) === 'YES' || attr(holder, 'all') === 'YES');
	if (field.webMask === 'detector') return !!checked(field.attr);
	if (!holder) return '';
	return checked('audio') ? checked('video') ? 'audioAndVideo' : 'audio' : checked('video') ? 'video' : 'none';
}

function editWebMask(doc, el, holder, field, value, { addChild, pathParent }) {
	const isMedia = field.webMask === 'media';
	const flags = isMedia ? media : detectors;
	if (holder && (elements(holder).length || holder.attrs.some(a => [...flags, 'all', 'none'].includes(a.n) && !['YES', 'NO'].includes(a.v)))) {
		throw new Error('This WebKit configuration contains unsupported values.');
	}
	if (isMedia && !value) {
		if (!holder) return [];
		if (holder.kids.length || holder.attrs.some(a => !['key', 'all', 'none', ...media].includes(a.n))) {
			throw new Error('Resetting playback would remove other properties.');
		}
		return xml.removeElement(doc.xml, holder);
	}
	const active = flags.filter(name => isMedia ? value === name || value === 'audioAndVideo' :
		field.attr === name ? value === 'YES' : holder && (attr(holder, name) === 'YES' || attr(holder, 'all') === 'YES'));
	if (!active.length) active.push('none');
	if (!holder) {
		const parent = pathParent(el, field.path);
		if (!parent) throw new Error('The WebKit configuration is ambiguous.');
		const [name, key] = field.path[1];
		const mask = { name, attrs: [['key', key], ...active.map(name => [name, 'YES'])] };
		return addChild(doc, parent.el, parent.index ? mask : {
			name: config[0], attrs: [['key', config[1]]], kids: [mask, { name: 'wkPreferences', attrs: [['key', 'preferences']] }],
		});
	}
	const edits = [];
	for (const name of [...flags, 'none', 'all']) {
		if (active.includes(name)) edits.push(...xml.setAttr(doc.xml, holder, name, 'YES'));
		else if (attr(holder, name) === 'YES' || (name === field.attr && value === 'NO')) edits.push(...xml.removeAttr(doc.xml, holder, name));
	}
	return edits;
}

module.exports = { mediaPath, detectorPath, readWebMask, editWebMask };
