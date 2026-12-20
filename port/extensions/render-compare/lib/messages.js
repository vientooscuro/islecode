'use strict';
// What the page may ask for, checked before the host acts on it: known types, integer coordinates in range.

const MAX_COORD = 1 << 17;
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

/** The message if it is well formed, else undefined. */
function validatePageMessage(message) {
	if (!message || typeof message !== 'object' || typeof message.type !== 'string') return undefined;
	switch (message.type) {
		case 'ready':
		case 'export':
		case 'settings':
			return { type: message.type };
		case 'region': {
			const { seq, x, y, w, h, level } = message;
			if (!int(seq, 0, Number.MAX_SAFE_INTEGER) || !int(x, 0, MAX_COORD) || !int(y, 0, MAX_COORD) || !int(w, 1, MAX_COORD) || !int(h, 1, MAX_COORD)) return undefined;
			if (!int(level, 1, 4096) || (level & (level - 1)) !== 0) return undefined;
			return { type: 'region', seq, x, y, w, h, level };
		}
		case 'probe':
			return int(message.x, 0, MAX_COORD) && int(message.y, 0, MAX_COORD) ? { type: 'probe', x: message.x, y: message.y } : undefined;
		case 'frame':
			return int(message.index, 0, 10_000_000) ? { type: 'frame', index: message.index } : undefined;
		case 'openPair':
			return int(message.index, 0, 10_000_000) ? { type: 'openPair', index: message.index } : undefined;
		default:
			return undefined;
	}
}

module.exports = { validatePageMessage };
