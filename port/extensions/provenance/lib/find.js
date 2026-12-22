'use strict';
// Matches the lines of one file against the edits in the session logs.
const path = require('path');
const { contains, check } = require('./scan');
const { Indexes, opsOf, readRecord, nameNeedle } = require('./index');
const { findSessions, logHomes, rootOf } = require('./sessions');
const { blame, relative, repository } = require('./git');
const { agentText, claudeEdits, claudePrompt, codexEdits, codexPrompt, resolveFile } = require('./records');
const { EXACT, NONE, better, lineCounts, matchBlock } = require('./match');

// An edit is made before the commit that holds it; clocks and hooks get a margin.
const SLACK = 10 * 60 * 1000;
const PARALLEL = 4;

const patchResult = (id, record) => ({ id, patch: record?.toolUseResult?.structuredPatch });

async function editsOf(session, index, op) {
	const record = await readRecord(session.file, op);
	if (!record) {
		return [];
	}
	if (session.provider === 'codex') {
		return codexEdits(record).map(edit => ({ ...edit, file: resolveFile(edit.file, session.cwd) }));
	}
	const at = index.results.get(op.id);
	const result = at && patchResult(op.id, await readRecord(session.file, at));
	return claudeEdits(record, result).map(edit => ({ ...edit, file: resolveFile(edit.file, session.cwd) }));
}

class Finder {
	constructor(homes = logHomes()) {
		this.homes = homes;
		this.indexes = new Indexes();
		this.heads = new Map();
		// Which file names a log did not mention at a size, so a second question does not read it again.
		this.silent = new Map();
	}

	// For each wanted line: { blame, match? }. `match` is the recorded edit that wrote it.
	async lines({ file, text, lines, token, onProgress }) {
		const repo = await repository(path.dirname(file));
		const rel = relative(repo.top, file);
		const all = text.split(/\r?\n/);
		const counts = lineCounts(all);
		const first = Math.min(...lines);
		const entries = await blame(repo.top, rel, text, first, Math.max(...lines));
		const results = new Map(lines.map(line => [line, { blame: entries[line - first] ?? {}, match: undefined }]));
		const names = new Set([rel]);
		for (const entry of entries) {
			if (entry.filename) {
				names.add(entry.filename);
			}
		}
		const needles = [...new Set([...names].map(nameNeedle))];
		const sessions = await findSessions(repo, this.homes, this.heads, token);
		// A session that began after every line was committed wrote none of them.
		const newest = Math.max(...[...results.values()].map(result => (result.blame.sha ? result.blame.committerTime + SLACK : Infinity)));
		const candidates = sessions.filter(session => !(session.start > newest));
		let done = 0;
		let ahead = [];
		for (let i = 0; i < candidates.length; i++) {
			const session = candidates[i];
			check(token);
			onProgress?.(done++, candidates.length);
			// A log untouched since the best edit of every line cannot hold a later one.
			if ([...results.values()].every(result => result.match?.confidence === EXACT && session.stat.mtimeMs < result.match.time)) {
				break;
			}
			// The next few logs are read for the names together.
			if (i % PARALLEL === 0) {
				ahead = await Promise.all(candidates.slice(i, i + PARALLEL).map(next => this.indexes.files.has(next.file) || this.mentions(next, needles, token)));
			}
			if (!ahead[i % PARALLEL]) {
				continue;
			}
			const index = await this.indexes.get(session, session.stat, token);
			for (const op of opsOf(index)) {
				const wanted = op.files.some(name => {
					const root = rootOf(name, repo) ?? session.root;
					return names.has(relative(root, name));
				});
				if (!wanted || index.failed.has(op.id)) {
					continue;
				}
				for (const edit of await editsOf(session, index, op)) {
					if (names.has(relative(rootOf(edit.file, repo) ?? session.root, edit.file))) {
						this.score(results, all, counts, edit, op, session);
					}
				}
			}
		}
		return { repo, relative: rel, results };
	}

	async mentions(session, needles, token) {
		for (const needle of needles) {
			const key = `${session.file}\0${needle}`;
			if (this.silent.get(key) === session.stat.size) {
				continue;
			}
			if (await contains(session.file, needle, token)) {
				return true;
			}
			if (this.silent.size >= 20_000) {
				this.silent.clear();
			}
			this.silent.set(key, session.stat.size);
		}
		return false;
	}

	score(results, all, counts, edit, op, session) {
		for (const [line, result] of results) {
			const commit = result.blame;
			if (commit.sha && op.time > commit.committerTime + SLACK) {
				continue;
			}
			let found;
			for (const block of edit.blocks) {
				const match = matchBlock(all, line, block, counts);
				if (match && (!found || match.confidence > found.confidence)) {
					found = match;
				}
			}
			const candidate = found && { ...found, time: op.time, age: session.stat.mtimeMs, session, op };
			if (candidate && candidate.confidence > NONE && better(candidate, result.match)) {
				result.match = candidate;
			}
		}
	}

	// The conversation around one match: the request, the model, the agent's words and the files of the turn.
	async turn(match, token) {
		const { session, op } = match;
		const index = await this.indexes.get(session, session.stat, token);
		const prompt = index.prompts.findLast(prompt => prompt.offset < op.offset);
		const next = index.prompts.find(prompt => prompt.offset > op.offset);
		const read = session.provider === 'claude' ? claudePrompt : codexPrompt;
		let request = prompt && read(await readRecord(session.file, prompt));
		let brief;
		if (session.agent && session.parent) {
			// A subagent is briefed by the lead: the person's words are in the lead's log.
			const parent = { ...session, file: session.parent, agent: false, parent: undefined, firstOrdinal: 0 };
			const stat = await require('fs').promises.stat(parent.file).catch(() => undefined);
			const asked = stat && (await this.indexes.get(parent, stat, token)).prompts.findLast(entry => entry.time <= op.time);
			if (asked) {
				brief = request;
				request = read(await readRecord(parent.file, asked));
			}
		}
		const turn = opsOf(index).filter(other => other.offset >= (prompt?.offset ?? 0) && other.offset < (next?.offset ?? Infinity) && !index.failed.has(other.id));
		const files = [...new Set(turn.flatMap(other => other.files))];
		const around = await this.words(session, op, prompt?.offset ?? 0, next?.offset);
		let model = around.model;
		model ??= index.models.findLast(entry => entry.offset < op.offset)?.model;
		return { request, brief, model, explanation: around.text, files, ops: turn, index };
	}

	// The last thing the agent said before the edit in this turn, else the first thing after it, and the model.
	async words(session, op, from, to) {
		const record = await readRecord(session.file, op);
		const own = session.provider === 'claude' ? record?.message?.model : undefined;
		const WINDOW = 1024 * 1024;
		const before = await this.rows(session.file, Math.max(from, op.offset - WINDOW), op.offset);
		let model = own;
		let text = agentText(record);
		for (let i = before.length - 1; i >= 0 && !text; i--) {
			text = agentText(before[i]);
		}
		if (!text) {
			const after = await this.rows(session.file, op.offset + op.length, Math.min(to ?? Infinity, op.offset + op.length + WINDOW));
			text = after.map(agentText).find(Boolean);
		}
		return { text, model };
	}

	async rows(file, from, to) {
		const fs = require('fs');
		const handle = await fs.promises.open(file, 'r');
		try {
			const size = Math.min(to, (await handle.stat()).size) - from;
			if (size <= 0) {
				return [];
			}
			const buffer = Buffer.allocUnsafe(size);
			const { bytesRead } = await handle.read(buffer, 0, size, from);
			return buffer.toString('utf8', 0, bytesRead).split('\n').flatMap(line => {
				try {
					return line ? [JSON.parse(line)] : [];
				} catch {
					return [];
				}
			});
		} finally {
			await handle.close();
		}
	}

	// What the turn did to one file, as diff text.
	async changes(session, turn, file) {
		const out = [];
		for (const op of turn.ops.filter(op => op.files.includes(file))) {
			for (const edit of (await editsOf(session, turn.index, op)).filter(edit => edit.file === file)) {
				for (const block of edit.blocks) {
					out.push('@@', ...block.removed.map(line => `-${line}`), ...block.lines.map((line, i) => `${block.added[i] ? '+' : ' '}${line}`));
				}
			}
		}
		return out.slice(0, 5000).join('\n');
	}
}

module.exports = { Finder };
