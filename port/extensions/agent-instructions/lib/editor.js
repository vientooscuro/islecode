'use strict';
// Plain data for the editor features of one instruction file.
const path = require('path');
const { posix } = path;
const { parse } = require('./markdown');
const { citedPath, createIndex } = require('./paths');
const { AGENTS } = require('./kinds');
const { readers } = require('./agents');
const { formatTokens, estimate } = require('./tokens');

const basesOf = rel => {
	const dirs = rel.split('/').slice(0, -1);
	return [...dirs.map((_, i) => dirs.slice(0, dirs.length - i).join('/')), ''];
};

// Cited paths and imports that exist, as `{ line, start, end, target }`.
function links(model, rel, text) {
	const doc = parse(text);
	const index = createIndex(model.names, model.dirs);
	const found = [];
	const add = (line, start, end, value) => {
		for (const base of basesOf(rel)) {
			const target = posix.normalize(base ? `${base}/${value}` : value).replace(/\/$/, '');
			if (index.files.has(target)) {
				found.push({ line, start, end, target });
				return;
			}
		}
	};
	for (const span of doc.spans) {
		const value = citedPath(span.text) ?? (/^[\w.-]+\.\w+$/.test(span.text) ? span.text : undefined);
		if (value) {
			add(span.line, span.start, span.start + value.length, value);
		}
	}
	for (const link of doc.links) {
		const value = link.text.replace(/#.*$/, '');
		if (value && !/^[a-z][\w+.-]*:/i.test(value)) {
			add(link.line, link.start, link.start + value.length, value);
		}
	}
	for (const item of doc.imports) {
		add(item.line, item.start, item.end, item.spec);
	}
	return found;
}

// Path completion after a backtick or `@`: one folder level of what has been typed.
function completions(model, rel, before) {
	const match = /(?:`|(?:^|\s)@)([\w./-]*)$/.exec(before);
	if (!match) {
		return [];
	}
	const imports = match[0].includes('@');
	const typed = match[1];
	const slash = typed.lastIndexOf('/') + 1;
	const own = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
	// Imports resolve from the file's folder, citations from the workspace folder.
	const base = posix.normalize(posix.join(imports ? own : '', typed.slice(0, slash) || '.')).replace(/^\.$|\/$/g, '');
	const list = (names, folder) => [...names].filter(name => name && (posix.dirname(name) === (base || '.'))).map(name => ({ label: posix.basename(name), folder }));
	const sorted = items => items.sort((a, b) => a.label.localeCompare(b.label));
	return [...sorted(list(model.dirs, true)), ...sorted(list(model.names, false))].slice(0, 500).map(item => ({ ...item, start: before.length - (typed.length - slash) }));
}

function lens(model, rel, text, options) {
	const file = model.files.get(rel);
	if (!file) {
		return undefined;
	}
	const ids = readers(model, options).get(file);
	const names = AGENTS.filter(agent => ids.includes(agent.id)).map(agent => agent.name);
	const skill = file.type?.kind === 'skill';
	return `${formatTokens(estimate(text))} tokens · ${names.length ? `${skill ? 'listed' : 'loaded'} by ${names.join(', ')}` : 'no agent loads this file'}`;
}

module.exports = { links, completions, lens };
