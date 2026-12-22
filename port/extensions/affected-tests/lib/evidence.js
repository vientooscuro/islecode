'use strict';
// How a run is shown: the command as a person can paste it, and the Markdown for a pull request.
const { LIMITS } = require('./select');

/** POSIX quoting for reading and pasting; the task itself gets the arguments without any shell. */
const quote = word => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.split("'").join("'\\''")}'`);

function commandLine(step, root) {
	const short = word => (root && word.startsWith(`${root}/`) && word.includes('node_modules/') ? `./${word.slice(root.length + 1)}` : root && word.startsWith(`${root}/.venv/`) ? word.slice(root.length + 1) : word);
	const line = step.argv.map(word => quote(short(word))).join(' ');
	return step.cwd ? `cd ${quote(step.cwd)} && ${line}` : line;
}

const duration = ms => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

/** File names are untrusted: no backtick, line break or markup of theirs survives. */
const plain = text => text.replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>#|@]/g, '\\$&');

function fenced(text) {
	let fence = '```';
	while (text.includes(fence)) {
		fence += '`';
	}
	return `${fence}sh\n${text}\n${fence}`;
}

function markdown(run, { outdated } = {}) {
	const state = run.commit ? `commit ${run.commit}` : `uncommitted on ${run.head.slice(0, 12)}, working tree fingerprint ${run.fingerprint.slice(0, 12)}`;
	const lines = [
		'## Affected tests',
		'',
		`- Result: ${run.passed ? 'passed' : 'failed'}${outdated ? ' (outdated: the files changed since)' : ''}`,
		`- State: ${state}`,
		`- Scope: ${run.label}, ${run.changed} changed files`,
		`- Ran: ${new Date(run.at).toISOString()}, ${duration(run.ms)}`,
		'',
		fenced(run.steps.map(step => `${step.command}${step.exit === 0 ? '' : ` # ${step.exit === undefined ? 'did not finish' : `exit ${step.exit}`}`}`).join('\n')),
		'',
	];
	for (const step of run.steps) {
		lines.push(`- ${step.tool}: ${step.whole ? 'whole suite' : 'selected'}. ${plain(step.reasons.join('; '))}${step.note ? `. Note: ${plain(step.note)}` : ''}`);
	}
	lines.push('', '### Not covered', '', ...run.uncovered.slice(0, 30).map(line => `- ${plain(line)}`));
	if (run.uncovered.length > 30) {
		lines.push(`- and ${run.uncovered.length - 30} more`);
	}
	lines.push(`- ${LIMITS}`, '');
	return lines.join('\n');
}

module.exports = { quote, commandLine, duration, markdown };
