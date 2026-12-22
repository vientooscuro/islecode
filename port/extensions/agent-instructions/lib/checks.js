'use strict';
// The diagnostics of the instruction files. Only warnings and hints, each about a fact: nothing about style.
const { posix } = require('path');
const { agentName } = require('./kinds');
const { plan, readers, flatten, totalTokens, CODEX_MAX_BYTES } = require('./agents');
const { citations, checkPath, holds, createIndex, closest } = require('./paths');
const { commandReferences, checkScript } = require('./commands');
const { findSecrets } = require('./secrets');
const { formatTokens } = require('./tokens');

const SKILL_KEYS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools', 'disallowed-tools', 'argument-hint', 'arguments', 'disable-model-invocation',
	'user-invocable', 'model', 'effort', 'context', 'agent', 'hooks', 'paths', 'shell', 'when_to_use', 'version'];
const KEYS = {
	skill: SKILL_KEYS,
	claudeRule: ['paths', 'description'],
	cursorRule: ['description', 'globs', 'alwaysApply'],
	copilotRule: ['applyTo', 'description', 'name', 'excludeAgent'],
};
const MAX_DESCRIPTION = 1024;
const MIN_DUPLICATE = 120;

const issue = (file, line, start, end, code, message, extra) => ({ file, line, start, end, severity: 'warning', code, message, ...extra });
const wholeLine = (file, line, code, message, extra) => issue(file.path, line, 0, file.doc.lines[line]?.length ?? 0, code, message, extra);

function frontmatterIssues(file) {
	const kind = file.type?.kind;
	const known = KEYS[kind];
	if (!known) {
		return [];
	}
	const found = [];
	const { front } = file.doc;
	if (front.unclosed) {
		return [wholeLine(file, 0, 'frontmatter', 'The frontmatter has no closing "---".')];
	}
	for (const [key, entry] of front.entries) {
		if (!known.includes(key)) {
			const near = closest(key, known);
			found.push(issue(file.path, entry.line, 0, key.length, 'frontmatter-key', `Unknown frontmatter key "${key}".`,
				{ severity: 'hint', fix: near && { title: `Rename to "${near}"`, text: near } }));
		}
	}
	const description = front.entries.get('description');
	if (kind === 'skill' && !description?.value) {
		found.push(wholeLine(file, description?.line ?? 0, 'description', 'A skill without a description is not picked up by agents.', {
			fix: description ? undefined : { title: 'Add a Description', insert: front.present ? { line: 1, text: 'description: \n' } : { line: 0, text: '---\ndescription: \n---\n' } },
		}));
	} else if (description && description.value.length > MAX_DESCRIPTION) {
		found.push(wholeLine(file, description.line, 'description', `The description is ${description.value.length} characters; the Agent Skills limit is ${MAX_DESCRIPTION}.`));
	}
	const value = key => front.entries.get(key)?.value;
	if (kind === 'cursorRule' && !value('description') && !value('globs') && value('alwaysApply') !== 'true') {
		found.push(wholeLine(file, 0, 'manual-rule', 'No description, globs or alwaysApply: Cursor applies this rule only when it is @-mentioned.', { severity: 'hint' }));
	}
	return found;
}

function importIssues(file, model, index) {
	const found = [];
	for (const item of file.resolved ?? []) {
		// `@types/node` and `@someone` are not imports.
		const meant = /\.(md|mdc|txt)$/i.test(item.spec) || /^(\.{1,2}|~)\//.test(item.spec);
		if (item.missing) {
			if (meant && !/[<>{}*]|path\/to/.test(item.spec)) {
				const same = index.byName.get(posix.basename(item.spec)) ?? [];
				const near = same.length === 1 ? posix.relative(posix.dirname(file.path), same[0]) : undefined;
				found.push(issue(file.path, item.line, item.start, item.end, 'import', `The imported file "${item.spec}" does not exist.`,
					{ fix: near && { title: `Import "${near}"`, text: `@${near}` } }));
			}
			continue;
		}
		const target = model.files.get(item.target);
		const reaches = (from, seen) => from && (from.real === file.real || (!seen.has(from.real) && seen.add(from.real) && (from.imports ?? []).some(next => reaches(model.files.get(next), seen))));
		if (reaches(target, new Set())) {
			found.push(issue(file.path, item.line, item.start, item.end, 'import-cycle', `"${item.spec}" imports this file again.`,
				{ fix: { title: 'Remove the Import', text: '' } }));
		}
	}
	return found;
}

function duplicateIssues(model, options) {
	const found = new Map();
	const { actives } = readers(model, options);
	for (const agent of ['claude', 'codex', 'cursor', 'copilot']) {
		for (const active of actives) {
			const first = new Map();
			for (const { file } of flatten(plan(model, agent, active, options).always)) {
				for (const paragraph of file.doc?.paragraphs ?? []) {
					if (paragraph.text.length < MIN_DUPLICATE) {
						continue;
					}
					const before = first.get(paragraph.text);
					if (before && before.real !== file.real) {
						found.set(`${file.path}:${paragraph.line}`, issue(file.path, paragraph.line, 0, file.doc.lines[paragraph.line].length, 'duplicate',
							`This paragraph is also in ${before.path}; ${agentName(agent)} loads both.`, { severity: 'hint', fix: { title: 'Remove This Paragraph', removeLines: [paragraph.line, paragraph.end] } }));
					} else if (!before) {
						first.set(paragraph.text, file);
					}
				}
			}
		}
	}
	return [...found.values()];
}

function sizeIssues(model, options) {
	const found = new Map();
	const limit = options.largeFileTokens ?? 6000;
	for (const agent of ['claude', 'codex', 'cursor', 'copilot']) {
		const loaded = flatten(plan(model, agent, '', options).always);
		const total = totalTokens(plan(model, agent, '', options).always);
		let bytes = 0;
		for (const { file } of loaded) {
			if (!file.doc) {
				continue;
			}
			if (agent === 'codex') {
				bytes += file.bytes;
				if (bytes > CODEX_MAX_BYTES) {
					found.set(`codex:${file.path}`, wholeLine(file, 0, 'codex-limit', `Codex reads at most 32 KiB of project instructions; ${bytes} bytes are loaded up to this file, and the rest is cut.`));
				}
			}
			if (file.tokens > limit && !found.has(file.path)) {
				found.set(file.path, wholeLine(file, 0, 'large', `${formatTokens(file.tokens)} tokens on every request, ${Math.round((file.tokens / total) * 100)}% of what ${agentName(agent)} always loads here.`, { severity: 'hint' }));
			}
		}
	}
	return [...found.values()];
}

// `ignored(paths)` resolves to the ones git ignores: build output is cited before it exists.
async function check(model, { manifests, renames = async () => new Map(), ignored = async () => new Set(), env = process.env, ...options }) {
	const index = createIndex(model.names, model.dirs);
	const found = [];
	const missing = [];
	const seen = new Set();
	// History is read once, and only when something is not where it is cited.
	let history;
	const exists = model.exists ?? (() => false);
	for (const file of model.files.values()) {
		// A linked file is reported once, at the file that holds the text.
		if (!file.doc || seen.has(file.real)) {
			continue;
		}
		seen.add(file.real);
		const own = file.link ? [...model.files.values()].find(other => other.real === file.real && !other.link) ?? file : file;
		const cited = new Set();
		const report = async (ref, value, link, code) => {
			if (holds(value, own.path, index, link)) {
				return;
			}
			history ??= await renames();
			const problem = checkPath(value, own.path, index, history, link);
			if (!problem || exists(problem.path)) {
				return;
			}
			const how = problem.renamed ? ' Git renamed it.' : '';
			missing.push({
				path: problem.path,
				issue: issue(own.path, ref.line, ref.start, ref.end, code, `"${value}" does not exist.${how}`,
					{ fix: problem.suggestion !== undefined && { title: `Change to "${problem.suggestion}"`, text: problem.suggestion } }),
			});
		};
		for (const ref of citations(own.doc)) {
			cited.add(`${ref.line}:${ref.start}`);
			await report(ref, ref.value, ref.link, 'path');
		}
		for (const ref of commandReferences(own.doc)) {
			if (cited.has(`${ref.line}:${ref.start}`)) {
				continue;
			}
			if (ref.tool === 'file') {
				await report(ref, ref.name, false, 'script-file');
				continue;
			}
			const problem = checkScript(ref, manifests, env);
			if (problem) {
				found.push(issue(own.path, ref.line, ref.start, ref.end, 'script', problem.message,
					{ fix: problem.suggestion && { title: `Change to "${problem.suggestion}"`, text: problem.suggestion } }));
			}
		}
		found.push(...frontmatterIssues(own), ...importIssues(own, model, index));
		for (const secret of findSecrets(own.doc.lines)) {
			found.push(issue(own.path, secret.line, secret.start, secret.end, 'secret', `This looks like ${secret.what}. Agents send this file to their provider.`));
		}
	}
	const skip = missing.length ? await ignored(missing.map(item => item.path)) : new Set();
	found.push(...missing.filter(item => !skip.has(item.path)).map(item => item.issue));
	found.push(...duplicateIssues(model, options), ...sizeIssues(model, options));
	return found.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.start - b.start);
}

module.exports = { check };
