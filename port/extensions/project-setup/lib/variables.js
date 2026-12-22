'use strict';
// Findings about environment variables. Names only: a value is never kept, shown or reported.
const fs = require('fs');
const path = require('path');
const { readText, names, resolveInside } = require('./files');

const EXAMPLES = ['.env.example', '.env.sample', '.env.template', '.env.dist', 'env.example', 'example.env'];
const isEnvFile = name => (name === '.env' || name.startsWith('.env.')) && !EXAMPLES.includes(name);
// Set by systems, runtimes and CI, not by the project's env files.
const SYSTEM = new Set(['NODE_ENV', 'PATH', 'HOME', 'USER', 'SHELL', 'PWD', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'TERM', 'CI', 'EDITOR', 'HOSTNAME', 'NODE_OPTIONS', 'NODE_PATH', 'NO_COLOR', 'FORCE_COLOR', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'JAVA_HOME', 'GOPATH', 'PYTHONPATH', 'VIRTUAL_ENV', 'OUT_DIR', 'RUST_LOG', 'RUST_BACKTRACE', 'MODE', 'DEV', 'PROD', 'SSR', 'BASE_URL', 'DEBUG']);
const isSystem = name => SYSTEM.has(name) || /^(?:XDG|npm|GITHUB|CARGO|VSCODE|ELECTRON|LC)_/.test(name);

// The names an env file assigns; a quoted value may span lines.
function envNames(text) {
	const out = [];
	let quote;
	for (const raw of text.split('\n')) {
		if (quote) {
			quote = raw.includes(quote) ? undefined : quote;
			continue;
		}
		const line = raw.trim().replace(/^export /, '');
		const at = line.indexOf('=');
		const name = line.slice(0, at).trim();
		if (at < 1 || !/^[A-Za-z_][\w.-]*$/.test(name)) {
			continue;
		}
		out.push(name);
		const value = line.slice(at + 1).trim();
		if (/^["'`]/.test(value) && value.indexOf(value[0], 1) < 0) {
			quote = value[0];
		}
	}
	return out;
}

const READS = [
	/\b(?:process\.env|import\.meta\.env|Bun\.env)\.([A-Z_][A-Z0-9_]*)/g,
	/\b(?:process\.env|import\.meta\.env|Bun\.env)\[[ \t]*["'`]([A-Za-z_]\w*)["'`][ \t]*\]/g,
	/\b(?:os\.environ\[|os\.environ\.get\(|os\.getenv\(|os\.Getenv\(|os\.LookupEnv\(|Deno\.env\.get\()[ \t]*["']([A-Za-z_]\w*)["']/g,
	/\bENV(?:\[|\.fetch\()[ \t]*["']([A-Za-z_]\w*)["']/g,
	/\benv::var(?:_os)?\([ \t]*"([A-Za-z_]\w*)"/g,
];
const DESTRUCTURED = /\{([^{}]{1,500})\}\s*=\s*process\.env\b/g;
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs)$/;
const SKIPPED = /(?:^|\/)(?:node_modules|vendor|dist|build|out|target|coverage|Pods|\.[^/]+|test|tests|__tests__|fixtures)\//;

// Every read of a variable in `text`: [name, line].
function codeReads(text) {
	const found = [];
	for (const pattern of READS) {
		for (const match of text.matchAll(pattern)) {
			found.push([match[1], match.index]);
		}
	}
	for (const match of text.matchAll(DESTRUCTURED)) {
		for (const part of match[1].split(',')) {
			const name = /^\s*([A-Z_][A-Z0-9_]*)/.exec(part)?.[1];
			if (name) {
				found.push([name, match.index]);
			}
		}
	}
	found.sort((a, b) => a[1] - b[1]);
	let line = 1;
	let from = 0;
	return found.map(([name, index]) => {
		for (let i = text.indexOf('\n', from); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) {
			line++;
			from = i + 1;
		}
		return [name, line];
	});
}

async function walk(root, limit, signal) {
	const out = [];
	const queue = [''];
	while (queue.length && out.length < limit && !signal?.aborted) {
		const relative = queue.shift();
		const entries = await fs.promises.readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const child = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory() && !SKIPPED.test(`${child}/`)) {
				queue.push(child);
			} else if (entry.isFile()) {
				out.push(child);
			}
		}
	}
	return out;
}

// The variables the sources read, each with its first place. Bounded: 2000 files, 24 MB.
async function scanCode(root, git, signal) {
	const listed = await git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { signal });
	const files = listed.ok || listed.stdout ? listed.stdout.split('\0') : await walk(root, 20_000, signal);
	const reads = new Map();
	let count = 0;
	let bytes = 0;
	for (const file of files) {
		if (!SOURCE.test(file) || SKIPPED.test(file)) {
			continue;
		}
		if (signal?.aborted || ++count > 2000 || bytes > 24 * 1024 * 1024) {
			break;
		}
		const text = await readText(root, file, 256 * 1024);
		if (text === undefined) {
			continue;
		}
		bytes += text.length;
		if (!text.includes('env') && !text.includes('ENV')) {
			continue;
		}
		for (const [name, line] of codeReads(text)) {
			if (!reads.has(name) && reads.size < 500) {
				reads.set(name, { file, line });
			}
		}
	}
	return reads;
}

const list = items => items.length > 3 ? `${items.slice(0, 3).join(', ')} and ${items.length - 3} more` : items.join(', ');

async function variableFindings({ root, env, git, signal, composeNames = [] }) {
	const entries = await names(root);
	const out = [];
	const example = new Map();
	for (const file of EXAMPLES.filter(name => entries.includes(name))) {
		for (const name of envNames(await readText(root, file) ?? '')) {
			if (!example.has(name)) {
				example.set(name, file);
			}
		}
	}
	const envFiles = entries.filter(isEnvFile).slice(0, 20);
	const set = new Set();
	for (const file of envFiles) {
		for (const name of envNames(await readText(root, file) ?? '')) {
			set.add(name);
		}
	}
	const missing = [...example.keys()].filter(name => !set.has(name) && env[name] === undefined);
	if (missing.length) {
		const from = example.get(missing[0]);
		const hasEnv = entries.includes('.env');
		out.push({
			id: `env:missing:${missing.join(',')}`, rank: 40, severity: 'error',
			title: hasEnv ? `.env lacks ${missing.length === 1 ? missing[0] : `${missing.length} variables`}` : `No .env: ${missing.length} ${missing.length === 1 ? 'variable' : 'variables'}`,
			detail: `listed in ${from}: ${list(missing)}`,
			file: from, line: 1,
			items: missing.slice(0, 50).map(name => ({ label: name, description: example.get(name), file: example.get(name) })),
			action: { kind: 'addEnv', names: missing },
		});
	}

	// Only a project that keeps env files has somewhere to document a variable.
	if (example.size || envFiles.length) {
		const reads = await scanCode(root, git, signal);
		const documented = new Set([...example.keys(), ...set, ...composeNames]);
		const unknown = [...reads].filter(([name]) => !documented.has(name) && !isSystem(name)).sort(([a], [b]) => a.localeCompare(b));
		if (unknown.length) {
			out.push({
				id: `env:undocumented:${unknown.map(([name]) => name).join(',')}`, rank: 90, severity: 'info',
				title: `${unknown.length} undocumented ${unknown.length === 1 ? 'variable' : 'variables'}`,
				detail: `read by code, in no env file: ${list(unknown.map(([name]) => name))}`,
				file: unknown[0][1].file, line: unknown[0][1].line,
				items: unknown.slice(0, 50).map(([name, at]) => ({ label: name, description: `${at.file}:${at.line}`, file: at.file, line: at.line })),
				action: { kind: 'open', file: unknown[0][1].file, line: unknown[0][1].line },
			});
		}
	}

	const tracked = await git(root, ['ls-files', '-z', '--', '.env', '.env.*'], { signal });
	for (const file of tracked.stdout.split('\0').filter(name => name === '.env' || /^\.env\.(?:[\w-]+\.)?local$/.test(name))) {
		out.push({
			id: `env:tracked:${file}`, rank: 80, severity: 'warning',
			title: `${file} is tracked by Git`, detail: 'its values are in the history',
			file, line: 1,
			action: { kind: 'terminal', command: `git rm --cached ${file}` },
		});
	}
	return out;
}

// Appends `NAME=` lines to .env, creating it; a .env that links outside the folder is left alone.
async function addToEnv(root, wanted) {
	const file = path.join(root, '.env');
	const info = await fs.promises.lstat(file).catch(() => undefined);
	if (!info) {
		await fs.promises.writeFile(file, wanted.map(name => `${name}=\n`).join(''), { flag: 'wx', mode: 0o600 });
		return wanted.length;
	}
	const real = await resolveInside(root, '.env');
	const text = await readText(root, '.env');
	if (!real || text === undefined) {
		throw new Error('.env is not a readable file inside this folder');
	}
	const have = new Set(envNames(text));
	const add = wanted.filter(name => !have.has(name));
	if (add.length) {
		await fs.promises.appendFile(real, `${text && !text.endsWith('\n') ? '\n' : ''}${add.map(name => `${name}=\n`).join('')}`);
	}
	return add.length;
}

module.exports = { variableFindings, envNames, codeReads, addToEnv };
