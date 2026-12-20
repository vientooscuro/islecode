'use strict';
// What a preview that died left behind: the Swift runtime's message on stderr, and the frames the kit wrote from its
// signal handler. A frame becomes file and line with `atos` against the image's debug info.
const path = require('node:path');
const { ARCH } = require('./kit-build');

const FATAL = /(?:Fatal error|Assertion failed|Precondition failed)[^\n]*/;
const LOCATION = /file (.+?), line (\d+)/;

/** { message, file?, line? } from the tail of stderr, or undefined when it holds no runtime error. */
function parseStderr(text) {
	const line = FATAL.exec(text)?.[0];
	if (!line) {
		return undefined;
	}
	const where = LOCATION.exec(line);
	return { message: line.replace(/,? file .+$/, '').trim(), ...(where ? { file: where[1], line: Number(where[2]) } : {}) };
}

/** Frames of the crash file the kit writes: "signal N", then "frame <addr> <base> <image path>" lines. */
function parseCrashFile(text) {
	const frames = [];
	let signal;
	for (const line of text.split('\n').slice(0, 200)) {
		const sig = /^signal (\d+)$/.exec(line);
		if (sig) {
			signal = Number(sig[1]);
			continue;
		}
		const frame = /^frame ([0-9a-f]{1,16}) ([0-9a-f]{1,16}) (\/.+)$/.exec(line);
		if (frame) {
			frames.push({ address: `0x${frame[1]}`, base: `0x${frame[2]}`, image: frame[3] });
		}
	}
	return { signal, frames };
}

/** `atos` runs, one per image: [{ image, args, frames }], skipping system images. */
function atosPlans(frames) {
	const byImage = new Map();
	for (const frame of frames) {
		if (/^\/(?:usr\/lib|System)\//.test(frame.image) || frame.image.includes('.simruntime') || frame.image.includes('/RSPreviewKit')) {
			continue;
		}
		const key = `${frame.image}@${frame.base}`;
		if (!byImage.has(key)) {
			byImage.set(key, { image: frame.image, base: frame.base, frames: [] });
		}
		byImage.get(key).frames.push(frame);
	}
	return [...byImage.values()].map(plan => ({ ...plan, args: ['atos', '-o', plan.image, '-arch', ARCH, '-l', plan.base, ...plan.frames.map(frame => frame.address)] }));
}

/** "func (in Image) (File.swift:12)" lines of atos for the addresses of a plan. */
function parseAtos(text) {
	return text.split('\n').filter(Boolean).map(line => {
		const where = /\((?:[^()]*\s)?([^()\s]+):(\d+)\)\s*$/.exec(line);
		return { text: line, ...(where ? { file: where[1], line: Number(where[2]) } : {}) };
	});
}

/** The first symbolicated frame inside the workspace (by file name, resolved against `files`), the user's own code. */
function firstUserFrame(symbolicated, resolve) {
	for (const item of symbolicated) {
		if (item.file && Number.isSafeInteger(item.line) && item.line > 0) {
			const file = resolve(item.file);
			if (file) {
				return { file, line: item.line, text: item.text };
			}
		}
	}
	return undefined;
}

module.exports = { parseStderr, parseCrashFile, atosPlans, parseAtos, firstUserFrame, basename: path.basename };
