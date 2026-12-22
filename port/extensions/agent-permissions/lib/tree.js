'use strict';
// The view's rows and the report as plain data.
const path = require('path');
const { visible, clip, redact } = require('./text');
const { parseRule } = require('./rules');
const { tightenings } = require('./edit');

const EDITABLE = new Set(['local', 'project', 'user']);
const FLAT = 12;
const MAX_ROWS = 500;

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const short = (text, max = 100) => clip(visible(text), max);
const firstLine = text => short(redact(text.split('\n')[0]));

/** How an item differs from what the person marked as seen. */
const change = (item, seen) => (!seen || !Object.hasOwn(seen, item.id) ? 'New' : seen[item.id] !== item.hash ? 'Changed' : '');
const unseen = (items, seen) => items.filter(item => change(item, seen));

const sourceNames = sources => [...new Set(sources.map(source => source.label))].join(', ');

/** The files a rule can be removed from, and the context menu that follows. */
function ruleTarget(rule, sources) {
	const files = [...new Set(sources.filter(source => EDITABLE.has(source.scope)).map(source => source.path))];
	const narrower = files.length ? tightenings(parseRule(rule)) : [];
	return {
		rule: files.length ? { text: rule, files, narrower } : undefined,
		context: ['entry', files.length ? 'removable' : '', narrower.length ? 'tightenable' : ''].filter(Boolean).join(' '),
	};
}

function findingRow(finding, key) {
	const children = finding.entries.slice(0, MAX_ROWS).map((item, i) => {
		const allow = item.row?.agent === 'claude' || item.dead?.list === 'allow';
		return {
			id: `${key}/${finding.level}/${finding.id}/${i}`, label: short(item.rule), icon: 'circle-small',
			description: [item.label, item.note].filter(Boolean).join(' · '),
			tooltip: { title: finding.title, lines: [item.note, item.path], code: redact(visible(item.rule)) },
			open: { path: item.path, line: item.line },
			...(allow ? ruleTarget(item.rule, item.row?.sources ?? [{ ...item.dead.source, scope: item.scope }]) : { context: 'entry' }),
		};
	});
	const only = children.length === 1 ? children[0] : undefined;
	return {
		id: `${key}/${finding.level}/${finding.id}`, label: finding.title, icon: finding.severity === 'error' ? 'error' : 'warning',
		color: finding.severity === 'error' ? 'list.errorForeground' : 'list.warningForeground',
		description: only ? only.label : '',
		tooltip: { title: finding.title, lines: [finding.detail, ...children.slice(0, 10).map(child => `${child.label} (${child.description})`)] },
		open: only?.open, context: only?.context, rule: only?.rule,
		children: only ? [] : children, expanded: false,
	};
}

const ICONS = { command: 'terminal', settings: 'settings-gear', hook: 'git-commit' };

function repoRow(item, seen, key) {
	const state = change(item, seen);
	return {
		id: `${key}/repo/${item.id}`, label: short(item.title),
		description: [state, firstLine(item.detail), item.file].filter(Boolean).join(' · '),
		icon: state ? 'circle-filled' : ICONS[item.kind] ?? 'file', color: state ? 'list.warningForeground' : undefined,
		tooltip: {
			title: visible(item.title),
			lines: [state && `${state} since you last marked this list as seen`, item.file, item.scripts.length ? `Runs files of this repository: ${item.scripts.map(visible).join(', ')}` : '', item.note],
			code: clip(redact(item.detail.split('\n').map(visible).join('\n')), 4000),
		},
		open: { path: item.path, line: item.line }, context: 'entry',
	};
}

function runRow(row, i, key, trusted) {
	const except = row.except?.length ? `except ${row.except.slice(0, 3).join(', ')}${row.except.length > 3 ? '…' : ''}` : '';
	const source = row.sources[0];
	// The repository's allow rules and extra directories wait for trust; its commands do not.
	const waits = trusted === false && (row.list === 'allow' || row.detail?.startsWith('additionalDirectories')) && row.sources.every(item => item.scope === 'project' || item.scope === 'local');
	return {
		id: `${key}/${row.agent}/${i}`, label: row.title,
		description: [sourceNames(row.sources), waits ? 'after you trust the folder' : '', except].filter(Boolean).join(' · '),
		icon: row.opening ? 'warning' : 'check', color: row.opening ? 'list.warningForeground' : undefined,
		tooltip: {
			title: row.title,
			lines: [row.opening && `This ${row.opening.why}`, except, ...row.sources.map(item => `${item.label}: ${item.path ?? 'no file'}`)],
			code: row.rule !== undefined ? redact(visible(row.rule)) : row.detail && clip(redact(visible(row.detail)), 2000),
		},
		open: source.path ? { path: source.path, line: source.line } : undefined,
		...(row.agent === 'claude' && row.rule !== undefined ? ruleTarget(row.rule, row.sources) : { context: 'entry' }),
	};
}

const RANK = { managed: 0, local: 1, project: 2, user: 3, state: 4 };
const GROUPS = [
	['Shell Commands', 'terminal', row => row.parsed?.tool === 'Bash'],
	['Files', 'files', row => ['Read', 'Edit', 'Write'].includes(row.parsed?.tool)],
	['Web', 'globe', row => ['WebFetch', 'WebSearch'].includes(row.parsed?.tool)],
	['MCP Tools', 'plug', row => row.parsed?.tool.startsWith('mcp__')],
	['Other Tools', 'tools', () => true],
];

function agentRow(id, label, runs, description, key, tooltip, trusted) {
	// The dangerous ones and the repository's own first: a long list is read from the top.
	const sorted = [...runs].sort((a, b) => Number(Boolean(b.opening)) - Number(Boolean(a.opening)) || Number(a.list !== 'other') - Number(b.list !== 'other') ||
		(RANK[a.sources[0].scope] ?? 9) - (RANK[b.sources[0].scope] ?? 9));
	let children = sorted.slice(0, MAX_ROWS).map((row, i) => runRow(row, i, key, trusted));
	if (sorted.length > FLAT) {
		const groups = new Map();
		const top = [];
		sorted.slice(0, MAX_ROWS).forEach((row, i) => {
			if (row.list === 'other' || row.opening) {
				top.push(children[i]);
				return;
			}
			const [name, icon] = GROUPS.find(group => group[2](row));
			if (!groups.has(name)) {
				groups.set(name, { id: `${key}/${id}/${name}`, label: name, icon, children: [], expanded: false });
			}
			groups.get(name).children.push(children[i]);
		});
		children = [...top, ...[...groups.values()].map(group => ({ ...group, description: String(group.children.length) }))];
	}
	if (sorted.length > MAX_ROWS) {
		children.push({ id: `${key}/${id}/more`, label: `${sorted.length - MAX_ROWS} more rules not shown`, icon: 'ellipsis', children: [] });
	}
	if (!children.length) {
		children = [{ id: `${key}/${id}/none`, label: 'No allow rules', icon: 'pass', children: [] }];
	}
	return { id: `${key}/${id}`, label, icon: 'hubot', description, tooltip: { title: label, lines: tooltip }, children, expanded: true };
}

/** With several folders, what the person's own settings cause is listed once, not under each. */
function split(models) {
	if (models.length < 2) {
		return { shared: [], own: models.map(model => model.findings) };
	}
	const shared = new Map();
	for (const finding of models.flatMap(model => model.findings).filter(item => item.level === 'user')) {
		const known = shared.get(finding.id);
		if (!known) {
			shared.set(finding.id, finding);
			continue;
		}
		const entries = new Map([...known.entries, ...finding.entries].map(item => [`${item.path}:${item.line}:${item.rule}`, item]));
		// Folders may see different subsets: the title follows the fullest one.
		shared.set(finding.id, { ...(finding.entries.length > known.entries.length ? finding : known), entries: [...entries.values()] });
	}
	return { shared: [...shared.values()], own: models.map(model => model.findings.filter(item => item.level !== 'user')) };
}

function sections(model, findings, seen, key) {
	const { claude, codex } = model;
	const agents = [];
	if (claude.present) {
		agents.push(agentRow('claude', 'Claude Code', claude.runs, claude.mode ? `${visible(claude.mode.value)} mode` : 'mode not set', key, [
			claude.trusted ? 'This folder is trusted' : 'This folder is not marked as trusted: the repository\'s allow rules and extra directories wait for trust, its hooks, env and helper commands can run before it',
			'Read-only commands run without asking in every mode',
			'Command line flags override these files; remote managed policy is not read',
		], claude.trusted));
	}
	if (codex.present) {
		agents.push(agentRow('codex', 'Codex', codex.runs, codex.trust ? `${visible(codex.trust)} folder` : 'folder not trusted', key,
			['Precedence between flags, a profile, the project and your file may differ from this list', codex.trust === 'trusted' ? '' : 'The repository\'s .codex folder is ignored until the folder is trusted']));
	}
	const result = [];
	if (!agents.length && !model.repo.length && !findings.length) {
		return result;
	}
	const fresh = unseen(model.repo, seen).length;
	result.push({
		id: `${key}/findings`, label: 'Findings', icon: 'shield', description: findings.length ? String(findings.length) : 'none',
		children: findings.map(finding => findingRow(finding, key)), expanded: findings.length > 0,
	});
	result.push({
		id: `${key}/comes`, label: 'Comes With This Repository', icon: 'repo', context: fresh ? 'unseen' : '',
		description: model.repo.length ? (fresh ? `${fresh} not seen yet` : String(model.repo.length)) : 'nothing that runs',
		children: [...model.repo].sort((a, b) => Number(!change(a, seen)) - Number(!change(b, seen))).map(item => repoRow(item, seen, key)), expanded: model.repo.length > 0,
	});
	result.push({ id: `${key}/runs`, label: 'Runs Without Asking', icon: 'unlock', children: agents, expanded: true });
	return result;
}

function tree(models, seen) {
	const { shared, own } = split(models);
	if (models.length === 1) {
		return sections(models[0], own[0], seen[models[0].root], 'f0');
	}
	const folders = models.map((model, i) => ({ id: `f${i}`, label: path.basename(model.root), icon: 'folder', children: sections(model, own[i], seen[model.root], `f${i}`), expanded: true }))
		.filter(row => row.children.length);
	return shared.length ? [{ id: 'user', label: 'Your Settings', icon: 'account', children: shared.map(finding => findingRow(finding, 'user')), expanded: true }, ...folders] : folders;
}

/** Inline code that nothing inside can close. */
function quote(text, max) {
	// Redacted before it is cut: half a secret is not recognized.
	const safe = clip(redact(visible(text)), max);
	const fence = '`'.repeat((safe.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0) + 1);
	return `${fence} ${safe} ${fence}`;
}

function report(models, seen) {
	const lines = ['# Agent Permissions'];
	const { shared, own } = split(models);
	const listed = findings => findings.flatMap(finding => [`- ${finding.title}. ${finding.detail}`,
		...finding.entries.slice(0, 50).map(item => `  - ${quote(item.rule)} (${[item.label, item.note].filter(Boolean).join(', ')})`)]);
	if (shared.length) {
		lines.push('', '## Your Settings', '', ...listed(shared));
	}
	for (const [i, model] of models.entries()) {
		if (models.length > 1) {
			lines.push('', `## ${visible(path.basename(model.root))}`);
		}
		lines.push('', '## Findings', '', ...(own[i].length ? listed(own[i]) : ['None.']));
		lines.push('', '## Comes With This Repository', '', ...(model.repo.length ? [] : ['Nothing that runs.']));
		for (const item of model.repo) {
			const state = change(item, seen[model.root]);
			lines.push(`- ${visible(item.title)} (${[item.file, state.toLowerCase()].filter(Boolean).join(', ')}): ${quote(item.detail, 500)}`);
		}
		for (const [name, agent] of [['Claude Code', model.claude], ['Codex', model.codex]]) {
			if (!agent.present) {
				continue;
			}
			lines.push('', `## Runs Without Asking: ${name}`, '');
			for (const row of agent.runs) {
				const rule = row.rule ?? row.detail;
				const except = row.except?.length ? `, except ${row.except.map(rule => quote(rule)).join(', ')}` : '';
				lines.push(`- ${row.title} (${sourceNames(row.sources)}${except})${rule !== undefined ? `: ${quote(rule, 500)}` : ''}`);
			}
		}
	}
	return `${lines.join('\n')}\n`;
}

module.exports = { tree, report, unseen };
