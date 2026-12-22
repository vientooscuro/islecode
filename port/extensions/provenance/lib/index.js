'use strict';
// The index of one session log: where its edits, their results, the person's messages and the model names are.
// Only places are kept, the text is read again when it is wanted.
const { scanLines, readRecord } = require('./scan');
const { claudePrompt, codexEdits, codexPrompt, resolveFile } = require('./records');

const NEEDLES = {
	claude: ['"name":"Edit"', '"name":"Write"', '"name":"MultiEdit"', '"structuredPatch"', '"is_error":true', '"type":"user"', '"relocatedCwd"'],
	codex: ['"FileChange"', '"patch_apply_end"', '"apply_patch"', '"user_message"', '"UserMessage"', '"turn_context"'],
};
const MAX_OPS = 50_000;

const match = (line, pattern) => pattern.exec(line)?.[1];
const unescape = text => {
	try {
		return JSON.parse(`"${text}"`);
	} catch {
		return text;
	}
};

const headText = (line, bytes) => line.toString('utf8', 0, Math.min(line.length, bytes));
const timeOf = line => {
	const at = line.lastIndexOf('"timestamp":"');
	return at < 0 ? 0 : Date.parse(line.toString('latin1', at + 13, at + 37).split('"')[0]) || 0;
};

const emptyIndex = () => ({ end: 0, size: 0, mtime: 0, ops: [], raw: [], structured: false, results: new Map(), failed: new Set(), prompts: [], models: [] });

function addClaude(index, session, line, offset, length) {
	const at = { offset, length };
	if (line.includes('"type":"tool_use"') && (line.includes('"name":"Edit"') || line.includes('"name":"Write"') || line.includes('"name":"MultiEdit"'))) {
		const text = line.toString('utf8');
		const files = [...text.matchAll(/"file_path":"((?:[^"\\]|\\.)*)"/g)].map(found => resolveFile(unescape(found[1]), session.cwd));
		if (files.length) {
			const id = match(text, /"type":"tool_use","id":"([^"]+)"/) ?? match(text, /"id":"(toolu_[^"]+)"/);
			index.ops.push({ ...at, id, files, time: timeOf(line) });
		}
		return;
	}
	if (line.includes('"tool_result"')) {
		const id = match(line.toString('latin1'), /"tool_use_id":"([^"]+)"/);
		if (!id) {
			return;
		}
		if (line.includes('"is_error":true')) {
			index.failed.add(id);
		} else if (line.includes('"structuredPatch"')) {
			index.results.set(id, at);
		}
		return;
	}
	if (line.includes('"type":"user"') && (session.agent || !line.includes('"isSidechain":true'))) {
		let record;
		try {
			record = JSON.parse(line.toString('utf8'));
		} catch {
			return;
		}
		if (claudePrompt(record)) {
			index.prompts.push({ ...at, time: timeOf(line) });
		}
	}
}

function addCodex(index, session, line, offset, length) {
	// A forked subagent starts with a copy of its parent's history.
	if (session.firstOrdinal && Number(match(headText(line, 200), /"ordinal":(\d+)/)) < session.firstOrdinal) {
		return;
	}
	const head = headText(line, 400);
	// Tool output can quote any of the needles.
	if (head.includes('_output"') || head.includes('"CommandExecution"') || head.includes('"McpToolCall"')) {
		return;
	}
	let record;
	try {
		record = JSON.parse(line.toString('utf8'));
	} catch {
		return;
	}
	const at = { offset, length };
	const time = Date.parse(record.timestamp) || 0;
	if (record.type === 'turn_context') {
		if (typeof record.payload?.cwd === 'string') {
			session.turnCwd = record.payload.cwd;
		}
		if (typeof record.payload?.model === 'string') {
			index.models.push({ offset, model: record.payload.model });
		}
		return;
	}
	const edits = codexEdits(record);
	if (edits.length) {
		const op = { ...at, id: edits[0].id, files: edits.map(edit => resolveFile(edit.file, session.turnCwd ?? session.cwd)), time };
		if (edits[0].raw) {
			index.raw.push(op);
		} else {
			index.structured = true;
			index.ops.push(op);
		}
	} else if (codexPrompt(record)) {
		index.prompts.push({ ...at, time });
	}
}

class Indexes {
	constructor() {
		this.files = new Map();
		this.count = 0;
	}

	// The index of a session file, continued from where it ended when the file has grown.
	async get(session, stat, token) {
		let index = this.files.get(session.file);
		if (index && index.size === stat.size && index.mtime === stat.mtimeMs) {
			return index;
		}
		if (!index || stat.size < index.size) {
			index = emptyIndex();
		}
		this.forget(session.file);
		const add = session.provider === 'claude' ? addClaude : addCodex;
		index.end = await scanLines(session.file, index.end, NEEDLES[session.provider], token, (line, offset, length) => {
			if (index.ops.length < MAX_OPS) {
				add(index, session, line, offset, length);
			}
		});
		index.size = stat.size;
		index.mtime = stat.mtimeMs;
		this.remember(session.file, index);
		return index;
	}

	remember(file, index) {
		this.files.set(file, index);
		this.count += index.ops.length + index.prompts.length + 1;
		for (const oldest of this.files.keys()) {
			if (this.count <= 200_000 || oldest === file) {
				break;
			}
			this.forget(oldest);
		}
	}

	forget(file) {
		const index = this.files.get(file);
		if (index) {
			this.count -= index.ops.length + index.prompts.length + 1;
			this.files.delete(file);
		}
	}
}

// What a log that edited the file must mention: its name with its folder, which fewer logs hold than the name.
const nameNeedle = file => JSON.stringify(file.split('/').slice(-2).join('/')).slice(1, -1);

const opsOf = index => (index.structured ? index.ops : [...index.ops, ...index.raw]);

module.exports = { Indexes, opsOf, readRecord, nameNeedle };
