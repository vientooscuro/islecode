'use strict';
// Copy Failure Summary: Markdown for a person or an agent. Every value comes from a log or the repository, so all of
// it is escaped or fenced. The command to reproduce is only quoted when the workflow's `run:` is plain.
const { slug } = require('./remotes');

const MAX_COMMAND_LINES = 12;
const UNSAFE = [/\$\{\{/, /\*\*\*/, /secrets\./i, /\$\{?[A-Za-z_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL)/i, /\$\{?(?:GITHUB|RUNNER|ACTIONS)_/, /(?:ghp_|gho_|ghs_|github_pat_|AKIA|sk-|xox[bp]-)[A-Za-z0-9_-]{10,}/, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/];

const indentOf = line => line.length - line.trimStart().length;
const unquote = value => value.trim().replace(/^(["'])(.*)\1$/, '$2');

/**
 * The `run:` steps of a workflow file: `{ name, run, directory }`. It reads the block style GitHub's documentation
 * writes, not all of YAML; what it cannot read gives no command.
 */
function workflowSteps(yaml) {
	const lines = yaml.replace(/\r/g, '').split('\n');
	const steps = [];
	let step;
	for (let i = 0; i < lines.length; i++) {
		const item = /^(\s*)- (\s*)(.*)$/.exec(lines[i]);
		let line = lines[i];
		if (item) {
			line = `${item[1]}  ${item[2]}${item[3]}`;
			step = { indent: indentOf(line) };
			steps.push(step);
		} else if (step && line.trim() && indentOf(line) < step.indent) {
			step = undefined;
		}
		const key = step && indentOf(line) === step.indent && /^\s*(name|run|working-directory):(?:\s+(.*))?$/.exec(line);
		if (!key) {
			continue;
		}
		let value = key[2] ?? '';
		const block = /^([|>])[-+]?$/.exec(value.trim());
		if (block) {
			const body = [];
			while (i + 1 < lines.length && (!lines[i + 1].trim() || indentOf(lines[i + 1]) > step.indent)) {
				body.push(lines[++i]);
			}
			const indent = Math.min(...body.filter(text => text.trim()).map(indentOf));
			value = body.map(text => text.slice(indent)).join(block[1] === '>' ? ' ' : '\n').trim();
		} else {
			value = unquote(value);
		}
		step[key[1] === 'working-directory' ? 'directory' : key[1]] = value;
	}
	return steps.filter(item => item.run);
}

/** The command of the step the API calls `stepName`, or undefined when it is not plain or not certain. */
function reproduceCommand(yaml, stepName) {
	// A default working directory or shell would change what the command does.
	if (/^[ \t]*defaults:/m.test(yaml)) {
		return undefined;
	}
	const matches = workflowSteps(yaml).filter(step => (step.name ?? `Run ${step.run.split('\n')[0]}`) === stepName);
	const [step] = matches;
	if (!step || matches.some(other => other.run !== step.run || other.directory !== step.directory)) {
		return undefined;
	}
	const directory = step.directory?.replace(/^\.\//, '');
	if (directory && !/^(?!\/|\.\.)[\w./-]+$/.test(directory)) {
		return undefined;
	}
	const command = `${directory && directory !== '.' ? `cd ${directory}\n` : ''}${step.run.trim()}`;
	return command.split('\n').length > MAX_COMMAND_LINES || UNSAFE.some(pattern => pattern.test(command)) ? undefined : command;
}

const escape = text => String(text).replace(/[\r\n]+/g, ' ').replace(/[\\`*_[\]<>#|~!]/g, '\\$&').replace(/@/g, '@\u200b');

function fence(text, language = '') {
	const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map(match => match[0].length));
	const marks = '`'.repeat(longest + 1);
	return `${marks}${language}\n${text}\n${marks}`;
}

const blobUrl = (repo, sha, file, line) => `https://${repo.host}/${slug(repo)}/blob/${encodeURIComponent(sha)}/${file.split('/').map(encodeURIComponent).join('/')}${line ? `#L${line}` : ''}`;

/**
 * `jobs` are `{ job, analysis }`: the analysis gives the failed step, the causes (with `location` from
 * lib/locate.js), the tail, the verdict label and the command.
 */
function failureSummary({ repo, run, jobs }) {
	const parts = [`## CI failure: ${escape(run.workflow)} #${run.number}`, `Branch ${escape(run.branch)}, commit ${escape(run.sha.slice(0, 7))}: ${escape(run.title)}\n${run.url}`];
	for (const { job, analysis } of jobs) {
		const section = [`### Job: ${escape(job.name)}${analysis.label ? ` (${escape(analysis.label)})` : ''}`];
		if (analysis.step) {
			section.push(`Failed step: ${escape(analysis.step)}${analysis.exitCode !== undefined ? `, exit code ${analysis.exitCode}` : ''}`);
		}
		if (analysis.error) {
			section.push(escape(analysis.error));
		}
		for (const cause of analysis.causes) {
			const file = cause.location?.repoPath;
			const where = file ? `\n[${escape(`${file}:${cause.line}`)}](${blobUrl(repo, run.sha, file, cause.line)})${cause.location.note ? ` ${escape(cause.location.note)}` : ''}` : '';
			section.push(`${fence(cause.kind === 'log' ? analysis.tail.join('\n') : cause.message)}${where}`);
		}
		if (analysis.command) {
			section.push(`Reproduce locally:\n${fence(analysis.command, 'sh')}`);
		}
		parts.push(section.join('\n\n'));
	}
	return `${parts.join('\n\n')}\n`;
}

module.exports = { failureSummary, reproduceCommand, workflowSteps, blobUrl };
