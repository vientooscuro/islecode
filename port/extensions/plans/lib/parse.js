'use strict';
// A Markdown file as a plan: its headings, its task items and what they name.

const MAX_TASKS = 1000;
const HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
const ITEM = /^([ \t>]*)(?:[-*+]|\d{1,9}[.)])[ \t]/;
const TASK = /^([ \t>]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])\](?=[ \t]|$)/;
const FENCE = /^[ \t>]*(`{3,}|~{3,})/;
const EXTENSIONS = new Set('c cc cpp cs css go gradle h hpp html java js json jsx kt m md mjs mm php plist proto py rb rs scss sh sql svelte swift toml ts tsx txt vue yaml yml'.split(' '));

/** The width of the indentation and quote marks before a line's content. */
function indentOf(line) {
	let width = 0;
	for (const char of line) {
		if (char === ' ' || char === '>') {
			width += 1;
		} else if (char === '\t') {
			width += 4 - (width % 4);
		} else {
			break;
		}
	}
	return width;
}

/** Text of a heading or a task as a tree label. */
function label(text) {
	return text.slice(0, 500).replace(/\[([^\[\]]*)\]\([^()]*\)/g, '$1').replace(/\*\*|__|`/g, '').trim();
}

function headingText(line, marks) {
	let text = line.slice(line.indexOf(marks) + marks.length).trim();
	let end = text.length;
	while (end && text[end - 1] === '#') {
		end--;
	}
	if (end === 0 || text[end - 1] === ' ') {
		text = text.slice(0, end);
	}
	return label(text);
}

function filePath(span) {
	let text = span.split('::')[0].replace(/:\d{1,7}(?:[-:]\d{1,7})?$/, '');
	if (text.startsWith('./')) {
		text = text.slice(2);
	}
	if (!text || text.length > 200 || /[\s*?<>{}$|"'\\=,;()]/.test(text) || text.includes('://') || /^[-/~@#.]\/|^[-/~]/.test(text) || text.split('/').includes('..') || !/[A-Za-z]/.test(text)) {
		return undefined;
	}
	const name = text.slice(text.lastIndexOf('/') + 1);
	const dot = name.lastIndexOf('.');
	const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
	return EXTENSIONS.has(extension) || (text.includes('/') && !text.endsWith('/')) ? text : undefined;
}

/** The paths and commit ids named in backticks. */
function mentions(text) {
	const files = new Set();
	const commits = new Set();
	for (const line of text.split('\n')) {
		const parts = line.split('`');
		for (let i = 1; i < parts.length - 1; i += 2) {
			const span = parts[i].trim();
			if (/^[0-9a-f]{7,40}$/.test(span) && /\d/.test(span) && /[a-f]/.test(span)) {
				commits.add(span);
			} else {
				const file = filePath(span);
				if (file) {
					files.add(file);
				}
			}
		}
	}
	return { files: [...files].slice(0, 8), commits: [...commits].slice(0, 4) };
}

const splitLines = text => text.split(/\r\n|\r|\n/);

function frontMatter(lines) {
	if (lines[0]?.trimEnd() !== '---') {
		return { start: 0 };
	}
	let status;
	for (let i = 1; i < Math.min(lines.length, 100); i++) {
		const line = lines[i].trimEnd();
		if (line === '---' || line === '...') {
			return { start: i + 1, status };
		}
		if (line.startsWith('status:')) {
			status = line.slice(7).trim().replace(/^["']|["']$/g, '').toLowerCase().slice(0, 40);
		}
	}
	return { start: 0 };
}

/**
 * `sections[].parent` and `tasks[].parent` are indexes, -1 for none. A task's `column` is the character between its
 * brackets, and `end` the line after its body. Section counts include their subsections.
 */
function parse(text) {
	const lines = splitLines(text);
	const { start, status } = frontMatter(lines);
	const sections = [];
	const tasks = [];
	let title;
	let fence;
	let comment = false;
	let inList = false;
	let section = -1;
	// The tasks a following one can be nested in.
	let open = [];
	let body;
	const bodyText = [];
	const closeBody = end => {
		if (body) {
			while (end > body.line + 1 && !lines[end - 1].trim()) {
				end--;
			}
			body.end = end;
			Object.assign(body, mentions(bodyText.join('\n')));
			body = undefined;
			bodyText.length = 0;
		}
	};
	for (let i = start; i < lines.length; i++) {
		const line = lines[i];
		const indent = indentOf(line);
		const blank = !line.trim();
		if (comment) {
			comment = !line.includes('-->');
			continue;
		}
		const marks = FENCE.exec(line)?.[1];
		if (fence) {
			if (marks && marks[0] === fence[0] && marks.length >= fence.length && line.trim().endsWith(marks[0])) {
				fence = undefined;
			}
			continue;
		}
		const heading = HEADING.exec(line);
		if (body && !blank && (heading || indent <= body.indent)) {
			closeBody(i);
		}
		if (marks && !(marks[0] === '`' && line.slice(line.indexOf(marks) + marks.length).includes('`')) && (indent < 4 || inList)) {
			fence = marks;
			continue;
		}
		const opened = line.lastIndexOf('<!--');
		if (opened >= 0 && line.indexOf('-->', opened) < 0 && line.slice(0, opened).split('`').length % 2) {
			comment = true;
		}
		if (blank) {
			continue;
		}
		if (heading) {
			const level = heading[1].length;
			const name = headingText(line, heading[1]);
			let parent = section;
			while (parent >= 0 && sections[parent].level >= level) {
				parent = sections[parent].parent;
			}
			section = sections.push({ title: name, level, line: i, parent, done: 0, total: 0 }) - 1;
			title ??= name || undefined;
			open = [];
			inList = false;
			continue;
		}
		const item = ITEM.test(line);
		if (indent >= 4 && !inList) {
			continue;
		}
		if (item) {
			inList = true;
		} else if (!indent) {
			inList = false;
			open = [];
		}
		const task = item && tasks.length < MAX_TASKS ? TASK.exec(line) : null;
		if (!task) {
			if (body) {
				bodyText.push(line);
			}
			continue;
		}
		closeBody(i);
		while (open.length && tasks[open.at(-1)].indent >= indent) {
			open.pop();
		}
		const column = task[1].length;
		body = { line: i, column, indent, checked: task[2] !== ' ', text: line.slice(column + 2).trim().slice(0, 1000), section, parent: open.at(-1) ?? -1, depth: open.length };
		bodyText.push(body.text);
		open.push(tasks.push(body) - 1);
		for (let at = section; at >= 0; at = sections[at].parent) {
			sections[at].total++;
			sections[at].done += body.checked ? 1 : 0;
		}
	}
	closeBody(lines.length);
	return { title, status, sections, tasks, total: tasks.length, done: tasks.filter(task => task.checked).length };
}

/** The first open task with no open task under it, among those `within` accepts. */
function nextTask(plan, within = () => true) {
	const covered = new Set(plan.tasks.filter(task => !task.checked && task.parent >= 0).map(task => task.parent));
	return plan.tasks.find((task, index) => !task.checked && !covered.has(index) && within(task));
}

function inSection(plan, task, section) {
	for (let at = task.section; at >= 0; at = plan.sections[at].parent) {
		if (at === section) {
			return true;
		}
	}
	return false;
}

/** The task a remembered `{line, text, nth}` still means, or nothing when the file no longer has it. */
function locate(plan, { line, text, nth }) {
	const same = plan.tasks.filter(task => task.text === text);
	return same.find(task => task.line === line) ?? same[nth ?? 0];
}

const occurrence = (plan, task) => plan.tasks.filter(other => other.text === task.text && other.line < task.line).length;

module.exports = { parse, mentions, label, splitLines, nextTask, inSection, locate, occurrence };
