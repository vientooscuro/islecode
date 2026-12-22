'use strict';
// Synthetic session logs in both formats and a real Git repository to point them at.
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectName } = require('../lib/sessions');

const ID = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = minutes => new Date(Date.UTC(2026, 0, 1, 12, minutes)).toISOString();

function fixture() {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-')));
	const repo = path.join(dir, 'app');
	// Laid out as a home folder, so that activate can be given `dir` as one.
	const homes = { claude: path.join(dir, '.claude', 'projects'), codex: path.join(dir, '.codex') };
	fs.mkdirSync(repo, { recursive: true });
	const git = (args, minutes = 60) =>
		childProcess.execFileSync('git', args, {
			cwd: repo,
			encoding: 'utf8',
			env: { ...process.env, GIT_AUTHOR_DATE: at(minutes), GIT_COMMITTER_DATE: at(minutes), GIT_AUTHOR_NAME: 'Dev', GIT_COMMITTER_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_EMAIL: 'dev@example.com', GIT_CONFIG_GLOBAL: os.devNull },
		});
	git(['init', '-q', '-b', 'main']);
	const write = (name, text) => {
		const file = path.join(repo, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	const commit = (message, minutes) => {
		git(['add', '-A'], minutes);
		git(['commit', '-qm', message], minutes);
	};
	const jsonl = (file, rows, minutes) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
		if (minutes !== undefined) {
			fs.utimesSync(file, new Date(at(minutes)), new Date(at(minutes)));
		}
		return file;
	};
	const claudeFile = (n, cwd = repo) => path.join(homes.claude, projectName(cwd), `${ID(n)}.jsonl`);
	const codexFile = n => path.join(homes.codex, 'sessions', '2026', '01', '01', `rollout-2026-01-01T12-00-00-${ID(n)}.jsonl`);
	return { dir, repo, homes, git, write, commit, jsonl, claudeFile, codexFile, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// Claude Code records, in the order of the real logs.
function claude(n, cwd) {
	const base = { sessionId: ID(n), cwd, isSidechain: false };
	let tool = 0;
	return {
		say: (minutes, text) => ({ ...base, type: 'assistant', timestamp: at(minutes), message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'text', text }] } }),
		ask: (minutes, text) => ({ ...base, type: 'user', timestamp: at(minutes), message: { role: 'user', content: text } }),
		use(minutes, name, input, { patch, failed } = {}) {
			const id = `toolu_${n}_${++tool}`;
			return [
				{ ...base, type: 'assistant', timestamp: at(minutes), message: { role: 'assistant', model: 'claude-test-1', content: [{ type: 'tool_use', id, name, input }] } },
				{ ...base, type: 'user', timestamp: at(minutes), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done', ...(failed && { is_error: true }) }] }, ...(patch && { toolUseResult: { filePath: input.file_path, structuredPatch: patch } }) },
			];
		},
	};
}

function codex(n, cwd, extra = {}) {
	let ordinal = 0;
	const row = (minutes, type, payload) => ({ timestamp: at(minutes), ordinal: ++ordinal, type, payload });
	return {
		meta: row(0, 'session_meta', { id: ID(n), cwd, ...extra }),
		context: (minutes, model) => row(minutes, 'turn_context', { cwd, model }),
		ask: (minutes, message) => row(minutes, 'event_msg', { type: 'user_message', message }),
		say: (minutes, message) => row(minutes, 'event_msg', { type: 'agent_message', message }),
		change: (minutes, changes, status = 'completed') => row(minutes, 'event_msg', { type: 'item_completed', item: { type: 'FileChange', id: `call_${n}_${ordinal}`, changes, status } }),
		patch: (minutes, input) => row(minutes, 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: `call_${n}_${ordinal}`, input }),
	};
}

module.exports = { ID, at, fixture, claude, codex };
