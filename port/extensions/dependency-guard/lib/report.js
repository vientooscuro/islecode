'use strict';
// The Markdown of the report and the hover. Everything from a repository or a registry is escaped.
const { onlineFacts } = require('./online');

const escape = text => String(text).replace(/[\\`*_{}[\]()<>#+\-.!|~&@:]/g, '\\$&').replace(/\s+/g, ' ');

/** A finding's title as a sentence before its detail. */
const sentence = title => (/[.?!]$/.test(title) ? title : `${title}.`);

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The facts of one added or changed dependency, a line each. */
function facts(item, online) {
	const lines = [];
	const version = item.change === 'major' ? `${item.from} to ${item.version}` : [item.version, item.spec && item.spec !== item.version ? `(${item.spec})` : ''].filter(Boolean).join(' ');
	const heading = { major: 'Major version change', changed: 'Changed dependency' }[item.change] ?? 'New dependency';
	lines.push(`${heading}${version ? `: ${version}` : ''}`);
	lines.push(`In ${item.file}${item.section ? `, ${item.section}` : ''}${item.uncommitted ? ', not committed' : ''}`);
	if (item.wasTransitive) {
		lines.push('Was already installed as a transitive dependency');
	}
	const registry = onlineFacts(online);
	if (registry) {
		lines.push(`Registry: ${registry}`);
	}
	if (online?.skipped) {
		lines.push(`Not checked online: ${online.skipped}`);
	}
	return lines;
}

function hoverMarkdown(item, online) {
	const lines = [`**${escape(item.name)}**`, ...facts(item, online).map(escape)];
	for (const found of item.findings) {
		lines.push(`**${escape(sentence(found.title))}** ${escape(found.detail)}`);
	}
	return lines.join('\n\n');
}

function report(model, online) {
	const section = (title, items) =>
		items.length
			? [
					`### ${title}`,
					'',
					...items.flatMap(item => {
						const [first, ...rest] = facts(item, online(item));
						return [`- **${escape(item.name)}**: ${escape([first, ...rest].join('. '))}`, ...item.findings.map(found => `  - ${escape(sentence(found.title))} ${escape(found.detail)}`)];
					}),
					'',
				]
			: [];
	const flagged = model.transitive.filter(item => item.findings.length);
	return [
		'## New dependencies',
		'',
		...section('Added', model.added),
		...section('Version and source changes', model.major),
		...(model.transitive.length
			? [
					`### Transitive`,
					'',
					[
						[model.transitive.filter(item => !item.changed).length, 'added'],
						[model.transitive.filter(item => item.changed).length, 'changed'],
					]
						.filter(([n]) => n)
						.map(([n, verb]) => `${count(n, 'transitive package')} ${verb}.`)
						.join(' '),
					'',
					...flagged.map(item => `- **${escape(item.name)}** ${escape(item.version ?? '')}: ${escape(item.findings.map(found => found.title).join(', '))}`),
					'',
				]
			: []),
	].join('\n').replace(/\n+$/, '\n');
}

module.exports = { report, hoverMarkdown, facts, escape, count };
