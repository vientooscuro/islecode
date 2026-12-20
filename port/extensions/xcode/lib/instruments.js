'use strict';

function parseTemplates(text) {
	return text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('=='));
}

// `xctrace list templates` prints "== Group ==" headings; a name can occur in two groups.
function groupTemplates(text) {
	const groups = [];
	for (const line of text.split('\n').map(item => item.trim()).filter(Boolean)) {
		const heading = /^== (.+) ==$/.exec(line);
		if (heading) {
			groups.push({ group: heading[1], names: [] });
		} else {
			groups.at(-1)?.names.push(line);
		}
	}
	return groups;
}

function recordArgs({ template, destination, process, output }) {
	const host = require('./selection').isMac(destination);
	return ['xctrace', 'record', '--template', template, ...(host ? [] : ['--device', destination.id]), '--attach', process, '--output', output, '--no-prompt'];
}

function traceName(template, app, date) {
	const safe = value => value.replace(/[^A-Za-z0-9._-]+/g, '_');
	const stamp = date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
	return `${safe(app)}-${safe(template)}-${stamp}.trace`;
}

module.exports = { parseTemplates, groupTemplates, recordArgs, traceName };
