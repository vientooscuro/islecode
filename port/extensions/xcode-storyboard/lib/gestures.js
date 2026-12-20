'use strict';
// Interface Builder stores pointer, scroll and remote buttons as different typed option sets.
const xml = require('./xml');
const { GESTURE_KINDS } = require('./library');
const { attr, elements } = xml;

const TV_GESTURES = GESTURE_KINDS.filter(tag => !['screenEdgePanGestureRecognizer', 'rotationGestureRecognizer', 'pinchGestureRecognizer'].includes(tag));
const gestureKinds = doc => doc.platform === 'tvos' ? TV_GESTURES : GESTURE_KINDS;
const POINTER = {
	section: 'Pointer', name: 'eventButtonMask', key: 'buttonMaskRequired',
	flags: [['primary', 'primaryButton', 'Primary Button'], ['secondary', 'secondaryButton', 'Secondary Button']],
};
const SCROLL = {
	section: 'Scroll Types', name: 'scrollTypes', key: 'allowedScrollTypesMask',
	flags: [['continuous', 'continuousScroll', 'Continuous (Trackpad)'], ['discrete', 'discreteScroll', 'Discrete (Scroll Wheel)']],
};
const REMOTE = {
	section: 'Remote Buttons', name: 'pressTypeMask', key: 'allowedPressTypes',
	flags: [['upArrow', 'pressUp', 'Up'], ['downArrow', 'pressDown', 'Down'], ['leftArrow', 'pressLeft', 'Left'], ['rightArrow', 'pressRight', 'Right'],
		['select', 'pressSelect', 'Select'], ['menu', 'pressMenu', 'Menu'], ['playPause', 'pressPlayPause', 'Play / Pause']],
};
const GESTURE_KEYS = [POINTER.key, SCROLL.key, REMOTE.key, 'allowedTouchTypes', 'name'];

function maskSection(doc, el, spec) {
	if (attr(el, spec.key) !== undefined) return;
	const matches = elements(el).filter(node => attr(node, 'key') === spec.key || node.name === spec.name);
	if (matches.length > 1) return;
	const holder = matches[0];
	const active = new Set();
	if (holder) {
		if (holder.name !== spec.name || attr(holder, 'key') !== spec.key || (!holder.self && doc.text.slice(holder.oe, holder.cs).trim())) return;
		for (const { n, v } of holder.attrs) {
			if (n === 'key') continue;
			if (!spec.flags.some(([name]) => name === n) || !['YES', 'NO'].includes(v)) return;
			if (v === 'YES') active.add(n);
		}
	}
	if (spec === POINTER && !active.size) active.add('primary');
	return { section: spec.section, fields: spec.flags.map(([flag, id, label]) => ({
		id, label, type: 'bool', def: active.has(flag), gesture: { spec, holder, active, flag },
	})) };
}

function gestureSections(doc, entry) {
	const { el, tag } = entry;
	if (doc.duplicates?.includes(entry.id) || el.attrs.some(a => ['ref', 'reference', 'target', 'source', 'destination'].includes(a.n))) return [];
	const sections = [];
	if (doc.platform === 'tvos') {
		if (tag === 'tapGestureRecognizer' || tag === 'pongPressGestureRecognizer') sections.push(maskSection(doc, el, REMOTE));
	} else if (doc.platform === 'ios') {
		if (tag === 'tapGestureRecognizer') sections.push(maskSection(doc, el, POINTER));
		if (tag === 'panGestureRecognizer' || tag === 'screenEdgePanGestureRecognizer') {
			const reset = (id, label, bound) => ({ id, label, type: 'bool', gesture: { bound }, def: attr(el, bound) === undefined });
			sections.push({ section: 'Touch Limits', fields: [
				reset('defaultMinimumTouches', 'Default Minimum (1)', 'minimumNumberOfTouches'),
				reset('unlimitedTouches', 'Unlimited Maximum', 'maximumNumberOfTouches'),
			] }, maskSection(doc, el, SCROLL));
		}
	}
	return sections.filter(Boolean);
}

function editGesture(doc, entry, field, value, addChild) {
	const { el } = entry;
	const { bound, spec, holder, active, flag } = field.gesture;
	if (bound) {
		if (value === 'YES') return xml.removeAttr(doc.xml, el, bound);
		const initial = bound === 'minimumNumberOfTouches' ? 1 : Number(attr(el, 'minimumNumberOfTouches') ?? 1);
		if (!Number.isInteger(initial) || initial < 1 || initial > 1e9) throw new Error('Set a valid minimum number of touches first.');
		return xml.setAttr(doc.xml, el, bound, String(initial));
	}
	const next = new Set(active);
	if (value === 'YES') next.add(flag);
	else next.delete(flag);
	// UITapGestureRecognizer forbids zero. IB selects the other button when the last one is unchecked.
	if (spec === POINTER && !next.size) next.add(flag === 'primary' ? 'secondary' : 'primary');
	const implicit = !next.size || (spec === POINTER && next.size === 1 && next.has('primary'));
	if (implicit) return holder ? xml.removeElement(doc.xml, holder) : [];
	if (!holder) {
		const attrs = [['key', spec.key], ...Array.from(next, name => [name, 'YES'])];
		return addChild(doc, el, { name: spec.name, attrs });
	}
	return spec.flags.flatMap(([name]) => next.has(name) ? xml.setAttr(doc.xml, holder, name, 'YES') : xml.removeAttr(doc.xml, holder, name));
}

module.exports = { gestureKinds, gestureSections, editGesture, GESTURE_KEYS };
