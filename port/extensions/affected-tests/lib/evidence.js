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

const MAX_SHOWN = 300;
const visible = text => text.replace(/[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '?');
const clip = word => (word.length > 120 ? `${word.slice(0, 120)}...` : word);

/** One step of the confirmation: tool, folder and program always, the arguments shortened and counted. */
function confirmation(step, root) {
	const [full, ...args] = step.argv;
	const program = root && full.startsWith(`${root}/`) ? `./${full.slice(root.length + 1)}` : full;
	let line = quote(clip(program));
	let shown = 0;
	while (shown < args.length && line.length + clip(args[shown]).length < MAX_SHOWN) {
		line += ` ${quote(clip(args[shown++]))}`;
	}
	const rest = args.slice(shown);
	if (rest.length) {
		line += ` ... and ${rest.length} more ${rest.every(word => word.startsWith('./')) ? 'files' : 'arguments'}`;
	}
	return `${visible(`${step.tool} in ${step.cwd || 'the workspace root'}, program ${program}`)}\n${visible(line)}`;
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
		...(run.moved ? ['- HEAD or the files changed while the tests ran'] : []),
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

module.exports = { quote, commandLine, confirmation, duration, markdown };
