'use strict';

// A line-based reading of Markdown, as much as the checks need: frontmatter, fences, code spans, links, `@` imports
// and paragraphs. It is not a CommonMark parser.

const unquote = value => value.trim().replace(/^(["'])(.*)\1$/s, '$2');

// Top-level keys only. YAML beyond that is left alone, so that no valid file is reported as broken.
function frontmatter(lines) {
	if (lines[0]?.trimEnd() !== '---') {
		return { present: false, end: 0, entries: new Map() };
	}
	const entries = new Map();
	let key;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i].trimEnd();
		if (line === '---') {
			return { present: true, end: i + 1, entries };
		}
		const match = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
		if (match) {
			key = match[1];
			const value = match[2].trim();
			entries.set(key, { line: i, value: /^[|>][+-]?$/.test(value) ? '' : unquote(value) });
		} else if (key && /^\s+\S|^-\s/.test(line)) {
			const entry = entries.get(key);
			const item = unquote(line.trim().replace(/^-\s+/, ''));
			entry.value = entry.value ? `${entry.value}${/^\s*-\s/.test(line) ? ',' : ' '}${item}` : item;
		}
	}
	return { present: true, unclosed: true, end: 0, entries };
}

const SHELL = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'shellsession']);

// A run of backticks opens a span that the next run of the same length closes.
function spansOf(line) {
	const runs = [...line.matchAll(/`+/g)].map(match => ({ at: match.index, size: match[0].length }));
	const next = new Map();
	const closing = new Array(runs.length);
	for (let i = runs.length - 1; i >= 0; i--) {
		closing[i] = next.get(runs[i].size);
		next.set(runs[i].size, i);
	}
	const spans = [];
	for (let i = 0; i < runs.length; i++) {
		if (closing[i] !== undefined) {
			const start = runs[i].at + runs[i].size;
			const end = runs[closing[i]].at;
			spans.push({ start, end, text: line.slice(start, end) });
			i = closing[i];
		}
	}
	return spans;
}

/** The line with the text of the spans, which are in order, as spaces. */
function blank(line, spans) {
	const parts = [];
	let at = 0;
	for (const { start, end } of spans) {
		parts.push(line.slice(at, start), ' '.repeat(end - start));
		at = end;
	}
	return parts.join('') + line.slice(at);
}

function parse(text) {
	const lines = text.split(/\r?\n/);
	const front = frontmatter(lines);
	const spans = [];
	const links = [];
	const imports = [];
	const commands = [];
	const paragraphs = [];
	const prose = [];
	let fence;
	let paragraph;
	const flush = () => {
		if (paragraph) {
			paragraphs.push(paragraph);
			paragraph = undefined;
		}
	};
	let heading = '';
	for (let i = front.end; i < lines.length; i++) {
		const line = lines[i];
		const mark = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
		if (fence) {
			if (mark && mark[1][0] === fence.mark[0] && mark[1].length >= fence.mark.length && !mark[2]) {
				fence = undefined;
			} else if (fence.shell) {
				const prompt = /^(\s*(?:\$\s+)?)(.*)$/.exec(line);
				commands.push({ line: i, start: prompt[1].length, text: prompt[2], block: fence.block, heading });
			}
			continue;
		}
		if (mark) {
			flush();
			fence = { mark: mark[1], shell: SHELL.has(mark[2].toLowerCase()), block: i };
			continue;
		}
		const title = /^#{1,6}\s+(.*)$/.exec(line);
		if (title) {
			heading = title[1];
		}
		if (!line.trim() || title) {
			flush();
		} else if (paragraph) {
			paragraph.text += `\n${line.trim()}`;
			paragraph.end = i;
		} else {
			paragraph = { line: i, end: i, text: line.trim() };
		}
		const code = spansOf(line);
		spans.push(...code.map(span => ({ ...span, line: i, heading })));
		const bare = blank(line, code);
		prose.push({ line: i, text: line });
		for (const match of bare.matchAll(/\]\(\s*<?([^()<>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
			const start = match.index + match[0].indexOf(match[1]);
			links.push({ line: i, start, end: start + match[1].length, text: match[1], heading });
		}
		for (const match of bare.matchAll(/(^|[\s(])@((?:~\/|\.{0,2}\/)?[\w.-][^\s)\]`'",;:]*)/g)) {
			const spec = match[2].replace(/(?<!\.)\.+$/, '');
			const start = match.index + match[1].length;
			imports.push({ line: i, start, end: start + spec.length + 1, spec });
		}
	}
	flush();
	return { lines, front, spans, links, imports, commands, paragraphs, prose };
}

module.exports = { parse, frontmatter, spansOf };
