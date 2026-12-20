'use strict';
// What the preview page may ask, validated field by field: the page shows data of the app under test.
const SCHEMES = ['system', 'light', 'dark'];
const ORIENTATIONS = ['auto', 'portrait', 'landscape'];
const CATEGORIES = ['default', 'xSmall', 'small', 'medium', 'large', 'xLarge', 'xxLarge', 'xxxLarge', 'accessibility1', 'accessibility2', 'accessibility3', 'accessibility4', 'accessibility5'];
const PHASES = ['down', 'move', 'up'];
const coordinate = value => typeof value === 'number' && Number.isFinite(value) && value >= -100 && value <= 20000;
const delta = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 5000;

function validatePageMessage(message) {
	switch (message?.type) {
		case 'ready':
		case 'refresh':
		case 'openError':
			return { type: message.type };
		case 'select':
			return typeof message.id === 'string' && message.id.length <= 4096 ? { type: 'select', id: message.id } : undefined;
		case 'options':
			return SCHEMES.includes(message.scheme) && ORIENTATIONS.includes(message.orientation) && CATEGORIES.includes(message.category)
				? { type: 'options', scheme: message.scheme, orientation: message.orientation, category: message.category }
				: undefined;
		case 'touch':
			return PHASES.includes(message.phase) && coordinate(message.x) && coordinate(message.y) ? { type: 'touch', phase: message.phase, x: message.x, y: message.y } : undefined;
		case 'scroll':
			return coordinate(message.x) && coordinate(message.y) && delta(message.dx) && delta(message.dy) ? { type: 'scroll', x: message.x, y: message.y, dx: message.dx, dy: message.dy } : undefined;
		default:
			return undefined;
	}
}

module.exports = { validatePageMessage, SCHEMES, ORIENTATIONS, CATEGORIES };
