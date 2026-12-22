'use strict';
// The change as Markdown for a pull request: what to look at and why. Names from the repository are code spans.
const { GROUPS } = require('./classify');

/** A code span that survives any name: a longer fence than the longest run of backticks inside. */
function code(text) {
	const flat = text.replace(/[\r\n\t]+/g, ' ');
	const fence = '`'.repeat(Math.max(0, ...(flat.match(/`+/g) ?? []).map(run => run.length)) + 1);
	const pad = /^`|`$/.test(flat) ? ' ' : '';
	return `${fence}${pad}${flat}${pad}${fence}`;
}

const counts = file => (file.binary ? 'binary' : `+${file.added} −${file.removed}`);
const LIMIT = 30;

function summary(change) {
	const by = id => change.files.filter(file => file.group === id);
	const added = change.files.reduce((sum, file) => sum + file.added, 0);
	const removed = change.files.reduce((sum, file) => sum + file.removed, 0);
	const out = [`## Review Summary`, '', `${change.files.length} files, +${added} −${removed}, against ${code(change.label)}.`];
	for (const group of GROUPS) {
		const files = by(group.id);
		if (!files.length) {
			continue;
		}
		out.push('', `### ${group.label} (${files.length})`, '');
		if (group.id === 'tests' || group.id === 'docs' || group.id === 'mechanical') {
			const listed = files.slice(0, 10).map(file => code(file.path)).join(', ');
			out.push(`${listed}${files.length > 10 ? ` and ${files.length - 10} more` : ''}`);
			continue;
		}
		for (const file of files.slice(0, LIMIT)) {
			const why = file.signals.map(signal => (signal.short ? signal.detail : `${signal.label} (line ${signal.line})`)).join('; ')
				|| [file.note, file.importedBy ? `imported by ${file.importedBy} files` : ''].filter(Boolean).join(', ');
			out.push(`- ${code(file.path)} ${counts(file)}${why ? `: ${why}` : ''}`);
		}
		if (files.length > LIMIT) {
			out.push(`- and ${files.length - LIMIT} more`);
		}
	}
	if (change.omitted || change.cut) {
		out.push('', `Not everything is listed: the change is over the size limit of the map.`);
	}
	return `${out.join('\n')}\n`;
}

module.exports = { summary, code };
