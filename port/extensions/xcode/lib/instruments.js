'use strict';

function parseTemplates(text) {
	return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('=='));
}

function recordArgs({ template, device, process, output }) {
	return ['xctrace', 'record', '--template', template, '--device', device, '--attach', process, '--output', output, '--no-prompt'];
}

function traceName(template, app, date) {
	const safe = value => value.replace(/[^A-Za-z0-9._-]+/g, '_');
	const stamp = date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
	return `${safe(app)}-${safe(template)}-${stamp}.trace`;
}

module.exports = { parseTemplates, recordArgs, traceName };
