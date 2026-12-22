'use strict';
// What each agent loads, in load order, when it is started in the workspace folder and works on the active file.
// The rules and how sure each one is are in port/notes.md, "Agent Instructions".
const { classify, parent } = require('./kinds');
const { matchesAny, splitGlobs } = require('./glob');

const MAX_IMPORT_DEPTH = 5;
const CODEX_MAX_BYTES = 32 * 1024;

// '' and every folder down to the active file's.
function dirsTo(active) {
	const dirs = [''];
	if (active) {
		const parts = parent(active).split('/').filter(Boolean);
		parts.forEach((_, i) => dirs.push(parts.slice(0, i + 1).join('/')));
	}
	return dirs;
}

const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const value = (file, key) => file.front?.get(key)?.value ?? '';

// A model is not changed after it is built.
const sorted = new WeakMap();
const seenBy = new WeakMap();

function plan(model, agent, active, options = {}) {
	const always = [];
	const onDemand = [];
	const seen = new Set();
	const files = model.files;
	const [root, ...nested] = dirsTo(active);
	let all = sorted.get(files);
	if (!all) {
		sorted.set(files, all = [...files.values()].sort((a, b) => a.path.localeCompare(b.path)));
	}
	const of = (kind, dir) => all.filter(file => file.type?.kind === kind && (dir === undefined || file.type.dir === dir));

	const entry = (file, reason, trail) => {
		const item = { file, reason, imports: [] };
		// Only Claude Code follows @imports.
		if (agent === 'claude' && file.imports?.length && trail.length < MAX_IMPORT_DEPTH) {
			for (const target of file.imports) {
				const next = files.get(target) ?? model.outsideFiles.get(target);
				if (next && !trail.includes(next.real) && !seen.has(next.real)) {
					seen.add(next.real);
					item.imports.push(entry(next, `imported by ${file.path}`, [...trail, next.real]));
				}
			}
		}
		return item;
	};
	const add = (list, file, reason) => {
		if (file && !seen.has(file.real)) {
			seen.add(file.real);
			list.push(entry(file, reason, [file.real]));
		}
	};
	const load = (path, reason) => add(always, files.get(path), reason);
	const demand = (file, reason) => add(onDemand, file, reason);
	const outside = group => (model.outside[group] ?? []).forEach(file => add(always, file, file.note));
	const skills = families => {
		for (const file of of('skill')) {
			if (families.includes(file.type.family)) {
				demand(file, 'skill: name and description are listed, the text loads when used');
			}
		}
		for (const file of model.outside[`${agent}Skills`] ?? []) {
			demand(file, file.note);
		}
	};
	// A rule with a list of globs: loaded when it matches the active file, on demand otherwise.
	const scoped = (file, key, anywhere, unscoped) => {
		const patterns = splitGlobs(value(file, key));
		const path = file.type.dir && active?.startsWith(`${file.type.dir}/`) ? active.slice(file.type.dir.length + 1) : active;
		if (!patterns.length) {
			unscoped(file);
		} else if (matchesAny(patterns, path, anywhere)) {
			add(always, file, `${key} matches the active file`);
		} else {
			demand(file, `loads for files matching ${patterns.join(', ')}`);
		}
	};

	if (agent === 'claude') {
		const mode = options.claudeReadsAgentsMd ?? 'whenNoClaudeMd';
		const readsAgents = mode === 'always' || (mode === 'whenNoClaudeMd' && !files.has('CLAUDE.md') && !files.has('.claude/CLAUDE.md'));
		const memory = (dir, reason) => {
			load(join(dir, 'CLAUDE.md'), reason);
			load(join(dir, '.claude/CLAUDE.md'), reason);
			load(join(dir, 'CLAUDE.local.md'), reason);
			if (readsAgents) {
				load(join(dir, 'AGENTS.md'), reason);
			}
		};
		const rules = dir => of('claudeRule', dir).forEach(file => scoped(file, 'paths', () => false, rule => add(always, rule, 'rule without paths')));
		outside('claude');
		outside('claudeParents');
		memory(root, 'at start');
		rules(root);
		for (const dir of nested) {
			memory(dir, `when it reads a file in ${dir}`);
			rules(dir);
		}
		all.filter(file => file.type?.kind === 'claudeRule').forEach(file => demand(file, `loads for files in ${file.type.dir}`));
		skills(['claude']);
	} else if (agent === 'codex') {
		outside('codex');
		outside('codexParents');
		load(files.has('AGENTS.override.md') ? 'AGENTS.override.md' : 'AGENTS.md', 'at start');
		for (const dir of nested) {
			demand(files.get(join(dir, 'AGENTS.override.md')) ?? files.get(join(dir, 'AGENTS.md')), `loads only when Codex starts in ${dir}`);
		}
		skills(['agents', 'codex']);
	} else if (agent === 'cursor') {
		load('.cursorrules', 'legacy rules file');
		load('AGENTS.md', 'at start');
		for (const dir of nested) {
			load(join(dir, 'AGENTS.md'), `for files in ${dir}`);
		}
		for (const file of of('cursorRule')) {
			const applies = dirsTo(active).includes(file.type.dir);
			if (!applies) {
				demand(file, `loads for files in ${file.type.dir}`);
			} else if (value(file, 'alwaysApply') === 'true') {
				add(always, file, 'alwaysApply');
			} else {
				scoped(file, 'globs', pattern => !pattern.includes('/'), rule => demand(rule, value(rule, 'description') ? 'the agent decides from the description' : 'only when @-mentioned'));
			}
		}
		skills(['cursor', 'agents', 'claude']);
	} else {
		outside('copilot');
		const relative = () => true;
		for (const file of [...of('copilotRule'), ...of('claudeRule', '')]) {
			const claude = file.type.kind === 'claudeRule';
			scoped(file, claude ? 'paths' : 'applyTo', relative, rule => (claude ? add(always, rule, 'rule without paths') : demand(rule, 'no applyTo: listed by description')));
		}
		for (const path of ['.claude/CLAUDE.md', '.github/copilot-instructions.md', 'AGENTS.md', 'CLAUDE.local.md', 'CLAUDE.md']) {
			load(path, 'at start');
		}
		for (const dir of nested) {
			demand(files.get(join(dir, 'AGENTS.md')), 'nested AGENTS.md is off by default (chat.useNestedAgentsMdFiles)');
		}
		skills(['github', 'claude', 'agents']);
	}
	return { always, onDemand };
}

const flatten = items => items.flatMap(item => [item, ...flatten(item.imports)]);

const totalTokens = items => flatten(items).reduce((sum, item) => sum + item.file.tokens, 0);

// The agents that get each file of the workspace, at some active file.
function readers(model, options) {
	const mode = options?.claudeReadsAgentsMd ?? 'whenNoClaudeMd';
	const cached = seenBy.get(model)?.get(mode);
	if (cached) {
		return cached;
	}
	const found = new Map();
	const actives = new Set(['']);
	for (const file of model.files.values()) {
		if (file.type?.dir) {
			actives.add(`${file.type.dir}/x`);
		}
	}
	for (const agent of ['claude', 'codex', 'cursor', 'copilot']) {
		for (const active of actives) {
			const { always, onDemand } = plan(model, agent, active, options);
			for (const { file } of flatten([...always, ...onDemand])) {
				if (!found.has(file.real)) {
					found.set(file.real, new Set());
				}
				found.get(file.real).add(agent);
			}
		}
	}
	const result = { get: file => ['claude', 'codex', 'cursor', 'copilot'].filter(id => found.get(file.real)?.has(id)), actives };
	if (!seenBy.has(model)) {
		seenBy.set(model, new Map());
	}
	seenBy.get(model).set(mode, result);
	return result;
}

module.exports = { plan, readers, flatten, totalTokens, dirsTo, CODEX_MAX_BYTES, MAX_IMPORT_DEPTH };
