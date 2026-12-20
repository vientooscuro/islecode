'use strict';
// The control file: how the extension changes what a running app's camera plays. The library (kit/Engine.m, ReadControl)
// polls it every 250 ms and reads a JSON object; a key that is missing keeps its value, and a new `restart` number plays
// the video from its start. The file is replaced by a rename, so the library never reads half of it.
const fs = require('node:fs');
const path = require('node:path');

const KEYS = ['video', 'loop', 'fps', 'mirror', 'rotation', 'paused', 'restart'];

function serialize(state) {
	const out = {};
	for (const key of KEYS) {
		if (state[key] !== undefined) out[key] = state[key];
	}
	if (out.video !== undefined && typeof out.video !== 'string') throw new TypeError('video must be a path');
	for (const key of ['loop', 'mirror', 'paused']) {
		if (out[key] !== undefined && typeof out[key] !== 'boolean') throw new TypeError(`${key} must be a boolean`);
	}
	for (const key of ['fps', 'rotation', 'restart']) {
		if (out[key] !== undefined && !Number.isFinite(out[key])) throw new TypeError(`${key} must be a number`);
	}
	return JSON.stringify(out) + '\n';
}

async function write(file, state) {
	const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
	await fs.promises.writeFile(temporary, serialize(state), { mode: 0o600 });
	await fs.promises.rename(temporary, file);
}

module.exports = { KEYS, serialize, write };
