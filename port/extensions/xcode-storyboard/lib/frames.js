'use strict';
// Update Frames: writes the frames a simulator laid out into the document, so the canvas and Interface Builder agree with
// the running app. Only views the rendering reported, and only frames that differ by more than a thousandth of a point.
const xml = require('./xml');
const { frameOf } = require('./model');
const { ibNumber } = require('./format');

const EPSILON = 0.001;

/** `frames` is { objectId: { f: [x, y, w, h] } }; returns edits and the ids that changed. */
function updateFrames(doc, frames) {
	const edits = [];
	const changed = [];
	for (const [id, report] of Object.entries(frames ?? {})) {
		const entry = doc.objects.get(id);
		const found = entry && frameOf(entry.el);
		const f = report?.f;
		if (!found || !Array.isArray(f) || f.length !== 4 || !f.every(Number.isFinite)) {
			continue;
		}
		const names = ['x', 'y', 'width', 'height'];
		let touched = false;
		names.forEach((name, index) => {
			if (Math.abs(found[name] - f[index]) > EPSILON) {
				edits.push(...xml.setAttr(doc.xml, found.el, name, ibNumber(f[index])));
				touched = true;
			}
		});
		if (touched) {
			changed.push(id);
		}
	}
	return { edits, changed };
}

module.exports = { updateFrames };
