'use strict';
// Codex's config.toml layers and execpolicy rules. Read only: nothing here is written back.
const path = require('path');
const { readToml, readText, list, isObject, lineAt } = require('./files');
const { opensArgv } = require('./rules');
const { visible, clip } = require('./text');

// A project's config.toml cannot set these.
const PERSONAL_KEYS = ['notify', 'profile', 'profiles', 'model_provider', 'model_providers', 'openai_base_url', 'chatgpt_base_url', 'otel'];

const home = env => env.codexHome ?? path.join(env.home, '.codex');

/** The end of the bracket or parenthesis that opens at `start`, quotes skipped, or -1. */
function closing(code, start) {
	let depth = 0;
	let quote = '';
	for (let i = start; i < code.length; i++) {
		const c = code[i];
		if (quote) {
			if (c === '\\') {
				i++;
			} else if (c === quote) {
				quote = '';
			}
		} else if (c === '"' || c === "'") {
			quote = c;
		} else if (c === '(' || c === '[') {
			depth++;
		} else if ((c === ')' || c === ']') && --depth === 0) {
			return i;
		}
	}
	return -1;
}

/** `prefix_rule(pattern=[...], decision="...")` calls of an execpolicy file. */
function prefixRules(text) {
	const found = [];
	const code = text.replace(/^[ \t]*#.*$/gm, line => ' '.repeat(line.length));
	const call = /\bprefix_rule\s*\(/g;
	for (let match; (match = call.exec(code)) && found.length < 1000;) {
		const open = call.lastIndex - 1;
		const end = closing(code, open);
		if (end < 0) {
			break;
		}
		const body = code.slice(open + 1, end);
		call.lastIndex = end + 1;
		const key = /\bpattern\s*=\s*\[/.exec(body);
		const pattern = key ? body.slice(key.index + key[0].length - 1, closing(body, key.index + key[0].length - 1) + 1) : '';
		let words;
		try {
			words = JSON.parse(pattern.replace(/,\s*\]/g, ']'));
		} catch {
			continue;
		}
		found.push({ pattern: words, decision: /\bdecision\s*=\s*["'](\w+)["']/.exec(body)?.[1] ?? 'allow', line: lineAt(text, match.index) });
	}
	return found;
}

async function rules(dir, scope, label, errors, root) {
	const found = [];
	for (const entry of (await list(dir, root)).filter(item => item.name.endsWith('.rules')).slice(0, 50)) {
		const file = path.join(dir, entry.name);
		try {
			const text = await readText(file, undefined, root);
			for (const rule of prefixRules(text ?? '')) {
				found.push({ ...rule, source: { scope, label, path: file, line: rule.line } });
			}
		} catch (error) {
			errors.push({ file, message: error.message });
		}
	}
	return found;
}

async function read(root, env, errors) {
	const user = await readToml(path.join(home(env), 'config.toml'), errors);
	const project = path.join(home(env)) === path.join(root, '.codex') ? undefined : await readToml(path.join(root, '.codex', 'config.toml'), errors, root);
	const userRules = await rules(path.join(home(env), 'rules'), 'user', 'user', errors);
	const projectRules = await rules(path.join(root, '.codex', 'rules'), 'project', 'project shared', errors, root);
	return { user, project, userRules, projectRules };
}

function trustOf(root, data) {
	const projects = isObject(data?.projects) ? data.projects : {};
	for (let dir = root; ; dir = path.dirname(dir)) {
		if (Object.hasOwn(projects, dir) && typeof projects[dir]?.trust_level === 'string') {
			return projects[dir].trust_level;
		}
		if (dir === path.dirname(dir)) {
			return undefined;
		}
	}
}

const lineOf = (file, keys) => {
	const found = file.statements.find(statement => statement.path.length === keys.length && keys.every((key, i) => statement.path[i] === key));
	return found ? lineAt(file.text, found.start) : 0;
};

function evaluate(root, files) {
	const { user, project, userRules, projectRules } = files;
	const trust = trustOf(root, user?.data);
	const trusted = trust === 'trusted';
	const layers = [];
	const profile = typeof user?.data.profile === 'string' ? user.data.profile : undefined;
	if (profile && isObject(user.data.profiles) && Object.hasOwn(user.data.profiles, profile)) {
		layers.push({ file: user, data: user.data.profiles[profile], prefix: ['profiles', profile], label: `profile ${visible(profile)}`, scope: 'user' });
	}
	if (project && trusted) {
		layers.push({ file: project, data: project.data, prefix: [], label: 'project shared', scope: 'project' });
	}
	if (user) {
		layers.push({ file: user, data: user.data, prefix: [], label: 'user', scope: 'user' });
	}
	const value = keys => {
		for (const layer of layers.filter(item => item.scope !== 'project' || !PERSONAL_KEYS.includes(keys[0]))) {
			const found = keys.reduce((node, part) => node?.[part], layer.data);
			if (found !== undefined) {
				return { value: found, source: { scope: layer.scope, label: layer.label, path: layer.file.file, line: lineOf(layer.file, [...layer.prefix, ...keys]) } };
			}
		}
		return undefined;
	};
	const present = Boolean(user || project || userRules.length || projectRules.length);
	const fallback = fallbackValue => ({ value: fallbackValue, source: { scope: 'default', label: 'default, may differ by version', path: user?.file, line: 0 } });
	const sandbox = value(['sandbox_mode']) ?? fallback(trusted ? 'workspace-write' : 'read-only');
	const approval = value(['approval_policy']) ?? fallback('on-request');
	const network = value(['sandbox_workspace_write', 'network_access']);
	const runs = [];
	const extra = (title, found, detail) => runs.push({ list: 'other', agent: 'codex', title, detail, sources: [found.source] });
	if (present) {
		const asks = approval.value !== 'never';
		const policy = typeof approval.value === 'string' ? visible(approval.value) : 'granular';
		if (approval.value === 'untrusted') {
			extra('approval_policy untrusted is no longer supported', approval, 'What Codex does with it depends on the version');
		}
		if (sandbox.value === 'danger-full-access') {
			extra(asks ? 'Any command the model does not choose to ask about, with full access to this machine' : 'Any command, with full access to this machine', sandbox, `sandbox_mode is danger-full-access, approval_policy is ${policy}`);
		} else if (sandbox.value === 'workspace-write') {
			extra('Edit files in this project and /tmp', sandbox, `sandbox_mode is workspace-write, approval_policy is ${policy}`);
			extra('Any sandboxed command', approval, 'sandboxed commands run without a prompt');
			if (network?.value === true) {
				extra('Network from the sandbox', network, 'sandbox_workspace_write.network_access');
			}
			const roots = value(['sandbox_workspace_write', 'writable_roots']);
			for (const dir of Array.isArray(roots?.value) ? roots.value.filter(item => typeof item === 'string') : []) {
				extra(`Edit files in ${clip(visible(dir), 120)}`, roots, 'writable_roots');
			}
		} else {
			extra('Commands that only read', sandbox, `sandbox_mode is ${visible(sandbox.value)}`);
		}
	}
	const notify = value(['notify']);
	if (notify && Array.isArray(notify.value) && notify.source.scope === 'user') {
		extra('Runs the notify program', notify, notify.value.map(String).join(' '));
	}
	// Settings that look active and are not.
	const inert = [];
	for (const key of project ? PERSONAL_KEYS.filter(item => project.data[item] !== undefined) : []) {
		const found = project.statements.find(statement => statement.path[0] === key);
		inert.push({ name: key, note: 'a project file cannot set it', source: { scope: 'project', label: '.codex/config.toml', path: project.file, line: found ? lineAt(project.text, found.start) : 0 } });
	}
	if (approval.value === 'untrusted') {
		inert.push({ name: 'approval_policy = "untrusted"', note: 'no longer supported', source: approval.source });
	}
	for (const rule of [...userRules, ...(trusted ? projectRules : [])]) {
		if (rule.decision !== 'allow') {
			continue;
		}
		const words = rule.pattern.map(word => (Array.isArray(word) ? word.join('|') : String(word)));
		const text = clip(visible(words.join(' ')), 120);
		const title = words.length === 2 && /^(git|gh|docker|kubectl)$/.test(words[0]) ? `Any ${text}` : words.length === 1 ? `Any ${text} command` : `Any command starting with ${text}`;
		runs.push({ list: 'allow', agent: 'codex', title: `${title}, outside the sandbox`, rule: words.join(' '), sources: [rule.source], except: [], opening: opensArgv(rule.pattern) });
	}
	return { runs, inert, sandbox: present ? sandbox : undefined, approval, network, trust, present };
}

module.exports = { read, evaluate, prefixRules, PERSONAL_KEYS };
