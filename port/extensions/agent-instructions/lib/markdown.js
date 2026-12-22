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

function spansOf(line) {
	const spans = [];
	for (const match of line.matchAll(/(`+)(.+?)(?<!`)\1(?!`)/g)) {
		const start = match.index + match[1].length;
		spans.push({ start, end: start + match[2].length, text: match[2] });
	}
	return spans;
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
		const bare = code.reduce((rest, span) => rest.slice(0, span.start) + ' '.repeat(span.end - span.start) + rest.slice(span.end), line);
		prose.push({ line: i, text: line });
		for (const match of bare.matchAll(/\]\(\s*<?([^()<>\s]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
			const start = match.index + match[0].indexOf(match[1]);
			links.push({ line: i, start, end: start + match[1].length, text: match[1], heading });
		}
		for (const match of bare.matchAll(/(^|[\s(])@((?:~\/|\.{0,2}\/)?[\w.-][^\s)\]`'",;:]*)/g)) {
			const spec = match[2].replace(/\.+$/, '');
			const start = match.index + match[1].length;
			imports.push({ line: i, start, end: start + spec.length + 1, spec });
		}
	}
	flush();
	return { lines, front, spans, links, imports, commands, paragraphs, prose };
}

module.exports = { parse, frontmatter, spansOf };
