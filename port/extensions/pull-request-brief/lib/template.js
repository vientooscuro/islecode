'use strict';
// The repository's pull request template: found, read within bounds, and filled by inserting under known headings.
const fs = require('node:fs');
const path = require('node:path');
const { redact } = require('./safe');

const MAX_BYTES = 64 * 1024;
const FOLDERS = ['.github', '', 'docs'];
const NAME = /^pull_request_template\.(md|txt)$/i;
const DIRECTORY = /^pull_request_template$/i;

/**
 * A regular file of the repository, read up to the cap and redacted. One reached through a link is read only when the
 * target is a tracked file outside `.git`: else a link could put any local file into the description.
 */
async function read(real, file, tracked) {
	try {
		const full = fs.realpathSync(file);
		const stat = fs.statSync(full);
		if (!full.startsWith(real + path.sep) || !stat.isFile() || stat.size > MAX_BYTES) {
			return undefined;
		}
		const target = path.relative(real, full).split(path.sep);
		if (full !== file && (target.some(part => part.toLowerCase() === '.git') || !(await tracked(target.join('/'))))) {
			return undefined;
		}
		return redact(fs.readFileSync(full, 'utf8'));
	} catch {
		return undefined;
	}
}

const list = dir => {
	try {
		return fs.readdirSync(dir).sort();
	} catch {
		return [];
	}
};

/** `[{name, text}]`: the single default template, else those of the template folder. */
async function templates(root, tracked = async () => false) {
	const real = fs.realpathSync(root);
	const many = [];
	for (const folder of FOLDERS) {
		const dir = path.join(real, folder);
		for (const name of list(dir)) {
			if (NAME.test(name)) {
				const text = await read(real, path.join(dir, name), tracked);
				if (text !== undefined) {
					return [{ name: path.posix.join(folder, name), text }];
				}
			} else if (DIRECTORY.test(name)) {
				for (const inner of list(path.join(dir, name)).filter(file => /\.md$/i.test(file)).slice(0, 20)) {
					const text = await read(real, path.join(dir, name, inner), tracked);
					if (text !== undefined) {
						many.push({ name: inner, text });
					}
				}
			}
		}
	}
	return many;
}

// First match wins; the words of a heading only, so "Checklist" and the like stay untouched.
const KNOWN = [
	['summary', /^(summary|description|overview|what|why|what and why|what does this (pr|pull request|change) do)$/],
	['changes', /^(changes|what changed|what s changed|changes made|list of changes)$/],
	['read', /^(read closely|review notes|notes for (the )?reviewers?|reviewer notes|where to look|review focus)$/],
	['tested', /^(testing|tests|test plan|how (was|has) (this|it) (been )?tested|how to test|verification|testing done)$/],
	['dependencies', /^(dependencies|new dependencies|dependency changes|migrations?|database migrations?)$/],
	['api', /^(api( or schema)? changes|schema changes|api|public api)$/],
	['conflicts', /^(conflicts|merge conflicts)$/],
	['plan', /^(plan|plan steps|implementation plan)$/],
	['commits', /^(commits|changelog|change log)$/],
];

const words = heading => heading.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const keyOf = heading => KNOWN.find(([, pattern]) => pattern.test(words(heading)))?.[0];

/** The headings outside fences and comments, as `{line, level, key}`. */
function headings(lines) {
	const found = [];
	let fence;
	let comment = false;
	lines.forEach((line, i) => {
		if (comment) {
			comment = !line.includes('-->');
			return;
		}
		const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fence) {
			fence = marker?.startsWith(fence) ? undefined : fence;
		} else if (marker) {
			fence = marker;
		} else if (line.lastIndexOf('<!--') > line.lastIndexOf('-->')) {
			comment = true;
		} else {
			const match = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
			if (match) {
				found.push({ line: i, level: match[1].length, key: keyOf(match[2]) });
			}
		}
	});
	return found;
}

/**
 * Puts each of `blocks` (a Map from key to Markdown) at the end of the text under its heading. Nothing of the template
 * is changed or removed. Returns the text and the keys that found a heading.
 */
function fill(template, blocks) {
	const lines = template.replace(/\r\n/g, '\n').replace(/(?<!\n)\n+$/, '').split('\n');
	const all = headings(lines);
	const used = new Set();
	const inserts = [];
	all.forEach((heading, i) => {
		if (heading.key && blocks.has(heading.key) && !used.has(heading.key)) {
			used.add(heading.key);
			let end = all[i + 1]?.line ?? lines.length;
			while (end > heading.line + 1 && !lines[end - 1].trim()) {
				end--;
			}
			inserts.push([end, blocks.get(heading.key)]);
		}
	});
	for (const [at, block] of inserts.reverse()) {
		lines.splice(at, 0, '', ...block.split('\n'));
	}
	return { text: lines.join('\n'), used };
}

module.exports = { templates, fill, keyOf };
