'use strict';
// Ways to give a file to the agents that miss it: a link or an import, never an overwrite.
const fs = require('fs');
const path = require('path');
const { posix } = path;

const join = (dir, name) => (dir ? `${dir}/${name}` : name);
const link = (at, to, gives) => ({ label: `Link ${at} to ${to}`, detail: gives, op: { type: 'link', path: at, target: posix.relative(posix.dirname(at), to) } });

// The choices for one file; `missing` are the agent ids that do not get it.
function sharePlans(model, rel, missing) {
	const file = model.files.get(rel);
	if (!file?.type || !missing.length || file.outside) {
		return [];
	}
	const { kind, dir, family, skill } = file.type;
	const plans = [];
	const free = at => !model.files.has(at) && !model.names.includes(at) && !model.dirs.has(at);
	const offer = plan => free(plan.op.path) && plans.push(plan);
	if (kind === 'skill') {
		const from = posix.dirname(rel);
		if (missing.includes('claude')) {
			offer(link(join(dir, `.claude/skills/${skill}`), from, 'Claude Code, Cursor and Copilot read .claude/skills'));
		}
		if (family !== 'agents' && (missing.includes('codex') || missing.includes('cursor'))) {
			offer(link(join(dir, `.agents/skills/${skill}`), from, 'Codex, Cursor and Copilot read .agents/skills'));
		}
		return plans;
	}
	if (kind === 'cursorRule' || kind === 'claudeRule' || kind === 'copilotRule') {
		return [];
	}
	const agents = join(dir, 'AGENTS.md');
	const claude = join(dir, 'CLAUDE.md');
	if (rel !== agents) {
		offer(link(agents, rel, 'Codex, Cursor and Copilot read AGENTS.md'));
	}
	if (rel !== claude && missing.includes('claude')) {
		if (free(claude)) {
			offer(link(claude, rel, 'Claude Code reads CLAUDE.md'));
			plans.push({ label: `Create ${claude} that imports ${posix.basename(rel)}`, detail: 'Claude Code reads CLAUDE.md', op: { type: 'create', path: claude, content: `@${posix.relative(dir || '.', rel)}\n` } });
		} else if (model.files.get(claude)?.doc && !model.files.get(claude).link) {
			const text = model.files.get(claude).text;
			const line = `@${posix.relative(dir || '.', rel)}`;
			plans.push({ label: `Add ${line} to ${claude}`, detail: 'Claude Code follows the import', op: { type: 'append', path: claude, content: `${text && !text.endsWith('\n') ? '\n' : ''}\n${line}\n` } });
		}
	}
	return plans;
}

const describe = op => op.type === 'link' ? `Create the symbolic link ${op.path} pointing to ${op.target}.`
	: op.type === 'create' ? `Create ${op.path} with this content:\n\n${op.content}`
		: `Add to the end of ${op.path}:\n${op.content}`;

async function apply(root, op) {
	const target = path.join(root, op.path);
	const realRoot = await fs.promises.realpath(root);
	// A linked folder on the way must not carry the write outside the workspace.
	let parent = path.dirname(target);
	while (!fs.existsSync(parent)) {
		parent = path.dirname(parent);
	}
	const real = await fs.promises.realpath(op.type === 'append' ? target : parent);
	if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
		throw new Error(`${op.path} leads outside the workspace folder.`);
	}
	if (op.type === 'append') {
		await fs.promises.appendFile(target, op.content);
		return;
	}
	await fs.promises.mkdir(path.dirname(target), { recursive: true });
	if (op.type === 'link') {
		await fs.promises.symlink(op.target, target);
	} else {
		await fs.promises.writeFile(target, op.content, { flag: 'wx' });
	}
}

module.exports = { sharePlans, describe, apply };
