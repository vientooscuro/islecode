'use strict';
const { posix } = require('path');

const AGENTS = [
	{ id: 'claude', name: 'Claude Code' },
	{ id: 'codex', name: 'Codex' },
	{ id: 'cursor', name: 'Cursor' },
	{ id: 'copilot', name: 'Copilot' },
];

const agentName = id => AGENTS.find(agent => agent.id === id).name;

const parent = path => {
	const dir = posix.dirname(path);
	return dir === '.' ? '' : dir;
};

// What a workspace-relative path is to the agents, or undefined. `dir` is the folder the file speaks for.
function classify(path) {
	const name = posix.basename(path);
	let match;
	if ((match = /^(?:(.*)\/)?\.(claude|agents|github|cursor|codex)\/skills\/(?:.*\/)?([^/]+)\/SKILL\.md$/.exec(path))) {
		return { kind: 'skill', dir: match[1] ?? '', family: match[2], skill: match[3] };
	}
	if ((match = /^(?:(.*)\/)?\.cursor\/rules\/.+\.mdc$/.exec(path))) {
		return { kind: 'cursorRule', dir: match[1] ?? '' };
	}
	if ((match = /^(?:(.*)\/)?\.claude\/rules\/.+\.md$/.exec(path))) {
		return { kind: 'claudeRule', dir: match[1] ?? '' };
	}
	if ((match = /^(?:(.*)\/)?\.github\/instructions\/.+\.instructions\.md$/.exec(path))) {
		return { kind: 'copilotRule', dir: match[1] ?? '' };
	}
	if ((match = /^(?:(.*)\/)?\.github\/copilot-instructions\.md$/.exec(path))) {
		return { kind: 'copilot', dir: match[1] ?? '' };
	}
	if ((match = /^(?:(.*)\/)?\.claude\/CLAUDE\.md$/.exec(path))) {
		return { kind: 'claudeDot', dir: match[1] ?? '' };
	}
	const kind = {
		'AGENTS.md': 'agents', 'AGENTS.override.md': 'agentsOverride', 'CLAUDE.md': 'claude', 'CLAUDE.local.md': 'claudeLocal', '.cursorrules': 'cursorrules',
	}[name];
	return kind && { kind, dir: parent(path) };
}

module.exports = { AGENTS, agentName, classify, parent };
