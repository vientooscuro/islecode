'use strict';
// What the records of the two log formats say: the edits, the person's messages and the agent's words.
const path = require('path');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);

const lines = text => (typeof text === 'string' && text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : []);

const blocksOf = content => (Array.isArray(content) ? content : []);

const textOf = content =>
	(typeof content === 'string' ? content : blocksOf(content).filter(part => /^text$|^(input|output)_text$/i.test(part?.type)).map(part => part.text ?? '').join('\n'));

// A block from lines that each start with ' ', '+' or '-'.
function hunkBlock(hunk) {
	const block = { lines: [], added: [], removed: [] };
	for (const line of hunk) {
		if (line[0] === '-') {
			block.removed.push(line.slice(1));
		} else if (line[0] === '+' || line[0] === ' ') {
			block.lines.push(line.slice(1));
			block.added.push(line[0] === '+');
		}
	}
	return block;
}

function unifiedBlocks(diff) {
	const hunks = [];
	let hunk;
	for (const line of lines(diff)) {
		if (line.startsWith('@@')) {
			hunks.push((hunk = []));
		} else if (hunk) {
			hunk.push(line);
		}
	}
	return hunks.map(hunkBlock);
}

const wholeBlock = text => {
	const all = lines(text);
	return { lines: all, added: all.map(() => true), removed: [] };
};

// The new text of an Edit, where lines the old text already had were only carried over.
function replacedBlock(before, after) {
	const old = new Set(lines(before));
	const all = lines(after);
	return { lines: all, added: all.map(line => !old.has(line)), removed: lines(before).filter(line => !all.includes(line)), partial: true };
}

// The tool uses of one Claude assistant record as { id, file, blocks }. `result` is the toolUseResult of the answer,
// whose structured patch holds whole lines.
function claudeEdits(record, result) {
	const edits = [];
	for (const part of blocksOf(record?.message?.content)) {
		const input = part?.input;
		if (part?.type !== 'tool_use' || !EDIT_TOOLS.has(part.name) || typeof input?.file_path !== 'string') {
			continue;
		}
		const patch = result?.id === part.id ? result.patch : undefined;
		let blocks;
		if (patch?.length) {
			blocks = patch.map(hunk => hunkBlock(Array.isArray(hunk?.lines) ? hunk.lines : []));
		} else if (part.name === 'Write') {
			blocks = [wholeBlock(input.content)];
		} else {
			const list = part.name === 'MultiEdit' ? blocksOf(input.edits) : [input];
			blocks = list.map(edit => replacedBlock(edit?.old_string, edit?.new_string));
		}
		edits.push({ id: part.id, file: input.file_path, blocks });
	}
	return edits;
}

// An apply_patch envelope, as the older Codex logs record it.
function patchFiles(patch) {
	const files = [];
	let file;
	let hunk;
	const flush = () => {
		if (file && hunk?.length) {
			file.blocks.push(hunkBlock(hunk));
		}
		hunk = [];
	};
	for (const line of lines(patch)) {
		const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
		if (head) {
			flush();
			files.push((file = { file: head[2].trim(), blocks: [] }));
		} else if (line.startsWith('*** Move to: ') && file) {
			file.file = line.slice(13).trim();
		} else if (line.startsWith('@@')) {
			flush();
		} else if (line.startsWith('*** ')) {
			flush();
		} else if (file) {
			hunk.push(line);
		}
	}
	flush();
	return files;
}

const patchText = payload => {
	const input = payload?.input ?? payload?.arguments;
	if (typeof input !== 'string') {
		return undefined;
	}
	if (input.startsWith('*** Begin Patch')) {
		return input;
	}
	try {
		const parsed = JSON.parse(input);
		const text = parsed.input ?? parsed.patch;
		return typeof text === 'string' && text.startsWith('*** Begin Patch') ? text : undefined;
	} catch {
		return undefined;
	}
};

const changeBlocks = change => {
	const kind = change?.type ?? Object.keys(change ?? {})[0];
	const body = change?.type ? change : change?.[kind];
	if (kind === 'add') {
		return [wholeBlock(body?.content)];
	}
	return kind === 'update' ? unifiedBlocks(body?.unified_diff) : [];
};

// The file edits of one Codex record. `raw` marks an apply_patch call, which counts only in logs that record no
// outcome of it.
function codexEdits(record) {
	const payload = record?.payload;
	const item = payload?.type === 'item_completed' ? payload.item : payload;
	if (item?.type === 'FileChange' || payload?.type === 'patch_apply_end') {
		if (item.status === 'failed' || item.status === 'declined' || item.success === false) {
			return [];
		}
		return Object.entries(item.changes ?? {}).map(([file, change]) => ({
			id: item.id ?? item.call_id,
			file: change?.move_path ?? change?.update?.move_path ?? file,
			blocks: changeBlocks(change),
		}));
	}
	if ((payload?.type === 'custom_tool_call' || payload?.type === 'function_call') && payload.name === 'apply_patch') {
		return patchFiles(patchText(payload)).map(edit => ({ ...edit, id: payload.call_id, raw: true }));
	}
	return [];
}

// The request as the person wrote it, without what the tools put around it; undefined when nobody typed it.
function personText(text) {
	let clean = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
	if (clean.startsWith('# Files mentioned by the user:')) {
		clean = clean.split('\n## My request:')[1]?.trim() || clean;
	}
	const command = /<command-name>([^<]*)<\/command-name>/.exec(clean);
	if (command) {
		const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(clean)?.[1] ?? '';
		return `${command[1]} ${args}`.trim();
	}
	return !clean || clean.startsWith('<') || clean.startsWith('[Request interrupted') || clean.startsWith('Caveat:') ? undefined : clean;
}

function claudePrompt(record) {
	if (record?.type !== 'user' || record.isMeta || record.isCompactSummary || record.interruptedByCancel) {
		return undefined;
	}
	const content = record.message?.content;
	if (blocksOf(content).some(part => part?.type === 'tool_result')) {
		return undefined;
	}
	return personText(textOf(content));
}

function codexPrompt(record) {
	if (record?.type !== 'event_msg') {
		return undefined;
	}
	const payload = record.payload;
	if (payload?.type === 'user_message') {
		return personText(String(payload.message ?? ''));
	}
	return payload?.type === 'item_completed' && payload.item?.type === 'UserMessage' ? personText(textOf(payload.item.content)) : undefined;
}

// What the agent said in a record, if anything.
function agentText(record) {
	let text = '';
	if (record?.type === 'assistant') {
		text = textOf(record.message?.content);
	} else if (record?.type === 'event_msg') {
		const payload = record.payload;
		if (payload?.type === 'agent_message') {
			text = String(payload.message ?? '');
		} else if (payload?.type === 'item_completed' && payload.item?.type === 'AgentMessage') {
			text = textOf(payload.item.content);
		}
	} else if (record?.type === 'response_item' && record.payload?.type === 'message' && record.payload.role === 'assistant') {
		text = textOf(record.payload.content);
	}
	return text.trim() || undefined;
}

const resolveFile = (file, cwd) => (path.isAbsolute(file) ? path.normalize(file) : path.resolve(cwd, file));

module.exports = { agentText, claudeEdits, claudePrompt, codexEdits, codexPrompt, patchFiles, personText, resolveFile };
