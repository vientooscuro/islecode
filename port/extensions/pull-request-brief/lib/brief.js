'use strict';
// The brief: one Markdown block per kind of fact, in reading order. A kind without facts has no block.
const { code, text } = require('./safe');
const { fill } = require('./template');

const SUMMARY = '_Summary: write one or two sentences about what this changes and why._';
const NOT_TESTED = 'Not tested on this state of the code.';
const TITLES = { changes: 'What Changed', read: 'Read Closely', tested: 'How It Was Tested', dependencies: 'New Dependencies and Migrations', api: 'API or Schema Changes', conflicts: 'Conflicts With the Default Branch', plan: 'Plan Steps Completed', commits: 'Commits' };

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const capped = (items, limit, line) => [...items.slice(0, limit).map(line), ...(items.length > limit ? [`- and ${items.length - limit} more`] : [])];
const at = (file, line) => code(line ? `${file}:${line}` : file);

/** The first two folders of a path. */
const areaOf = file => {
	const parts = file.split('/');
	return parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join('/') : 'root';
};

function changes({ repo, review }) {
	const files = review?.files ?? repo.numbers;
	if (!files.length) {
		return undefined;
	}
	const sum = key => files.reduce((total, file) => total + file[key], 0);
	const areas = new Map();
	for (const file of files) {
		areas.set(areaOf(file.path), (areas.get(areaOf(file.path)) ?? 0) + 1);
	}
	const lines = [
		`${count(files.length, 'file')}, +${sum('added')} -${sum('removed')}, ${count(repo.total, 'commit')}${repo.ref ? ` against ${code(repo.ref)}` : ''}.`,
		'',
		...capped([...areas].sort((a, b) => b[1] - a[1]), 8, ([area, n]) => `- ${code(area)}: ${count(n, 'file')}`),
	];
	if (repo.uncommitted) {
		lines.push('', `Includes uncommitted changes in ${count(repo.uncommitted, 'file')}.`);
	}
	if (review?.omitted || review?.cut) {
		lines.push('', 'The change is over the size limit of Review Map: not every file is counted.');
	}
	return lines.join('\n');
}

function read({ review }) {
	const files = review?.files.filter(file => file.group === 'read') ?? [];
	if (!files.length) {
		return undefined;
	}
	return capped(files, 15, file => {
		const line = file.signals[0]?.line ?? file.line;
		// The link already names the first line.
		const where = signal => (signal.short ? `: ${text(signal.short)}` : signal.line && signal.line !== line ? ` (line ${Number(signal.line)})` : '');
		return `- ${at(file.path, line)} ${file.signals.map(signal => `${text(signal.label)}${where(signal)}`).join('; ')}`;
	}).join('\n');
}

function tested({ tests, repo }) {
	if (!tests?.run || tests.run.root !== repo.root) {
		return NOT_TESTED;
	}
	const { run, outdated } = tests;
	if (outdated || run.moved) {
		return `${NOT_TESTED} The last recorded run was for an earlier state.`;
	}
	const lines = [
		`${run.passed ? 'Passed' : '**Failed**'} on ${run.commit ? `commit ${code(run.commit.slice(0, 12))}` : 'this working tree'}. Scope: ${text(run.label)}, ${count(run.changed, 'changed file')}.`,
		'',
		...run.steps.map(step => `- ${code(step.command)} (${step.whole ? 'whole suite' : 'selected tests'}): ${step.exit === 0 ? 'passed' : step.exit === undefined ? 'did not finish' : `exit ${Number(step.exit)}`}`),
	];
	if (run.uncovered.length) {
		lines.push('', 'Not covered by the selection:', '', ...capped(run.uncovered, 8, line => `- ${text(line)}`));
	}
	return lines.join('\n');
}

function dependencies({ dependencies: found, migrations }) {
	const lines = [];
	const added = found ? [...found.added, ...found.major] : [];
	lines.push(...capped(added, 20, item => {
		const version = item.change === 'major' ? `${item.from} to ${item.version}` : item.version ?? item.spec ?? '';
		const notes = item.findings.map(finding => `\n  - ${text(finding.title)}: ${text(finding.detail)}`).join('');
		return `- ${code(item.name)}${version ? ` ${code(version)}` : ''} in ${code(item.file)}${item.change === 'major' ? ', major version change' : ''}${notes}`;
	}));
	if (found?.transitive.length) {
		lines.push(`- ${count(found.transitive.length, 'transitive package')} added or changed`);
		lines.push(...capped(found.transitive.filter(item => item.findings.length), 10, item => `  - ${code(item.name)}: ${text(item.findings.map(finding => finding.title).join(', '))}`));
	}
	lines.push(...capped(migrations?.files ?? [], 20, file => {
		const notes = file.findings.map(finding => `\n  - ${at(file.path, finding.line)} ${text(finding.title)}: ${text(finding.message)}`).join('');
		return `- Migration ${code(file.path)}${notes || ': no findings'}`;
	}));
	return lines.join('\n') || undefined;
}

function api({ review, contract }) {
	const found = (contract?.files ?? []).flatMap(file => file.findings.map(finding => ({ path: file.path, line: finding.line, note: `${text(finding.title)}: ${text(finding.message)}` })));
	// API Contract says what changed in a file; Review Map's signal for the same one adds nothing.
	const covered = new Set(found.map(entry => entry.path));
	for (const file of review?.files ?? []) {
		if (!covered.has(file.path)) {
			found.push(...file.signals.filter(signal => signal.id === 'api').map(signal => ({ path: file.path, line: signal.line, note: text(signal.detail || signal.label) })));
		}
	}
	return found.length ? capped(found, 15, entry => `- ${at(entry.path, entry.line)} ${entry.note}`).join('\n') : undefined;
}

function conflicts({ conflicts: found }) {
	if (!found?.files.length) {
		return undefined;
	}
	return [
		`Merging into ${code(found.base ?? 'the default branch')} now would conflict in ${count(found.files.length, 'file')}${found.commitsOnly ? ' (committed work only)' : ''}:`,
		'',
		...capped(found.files, 20, file => `- ${code(file)}`),
	].join('\n');
}

function plan({ plans }) {
	const lines = (plans ?? []).flatMap(entry => entry.steps.map(step => `- ${code(step.text)} (${at(entry.path, step.line)})`));
	return lines.length ? capped(lines, 30, line => line).join('\n') : undefined;
}

function commits({ repo }) {
	if (!repo.commits.length) {
		return undefined;
	}
	const lines = repo.commits.slice(0, 40).map(commit => `- ${code(commit.sha)} ${code(commit.subject)}`);
	if (repo.total > lines.length) {
		lines.push(`- and ${repo.total - lines.length} more`);
	}
	return lines.join('\n');
}

const SECTIONS = { changes, read, tested, dependencies, api, conflicts, plan, commits };

/**
 * `facts`: `{repo, review?, contract?, tests?, dependencies?, migrations?, conflicts?, plans?, unread: [names]}`; `template` is the
 * text of the repository's template, if any.
 */
function compose(facts, template) {
	const blocks = new Map();
	for (const [key, build] of Object.entries(SECTIONS)) {
		const block = build(facts);
		if (block) {
			blocks.set(key, block);
		}
	}
	const unread = facts.unread?.length ? `_Not checked, the tool failed: ${facts.unread.map(text).join(', ')}._` : undefined;
	const own = keys => keys.map(key => `## ${TITLES[key]}\n\n${blocks.get(key)}`);
	let parts;
	if (template === undefined) {
		parts = [SUMMARY, ...own([...blocks.keys()])];
	} else {
		const filled = fill(template, new Map([['summary', SUMMARY], ...blocks]));
		parts = [...(filled.used.has('summary') ? [] : [SUMMARY]), filled.text, ...own([...blocks.keys()].filter(key => !filled.used.has(key)))];
	}
	return `${[...parts, ...(unread ? [unread] : [])].join('\n\n')}\n`;
}

module.exports = { compose, SUMMARY, NOT_TESTED };
