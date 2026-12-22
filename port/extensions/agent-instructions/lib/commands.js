'use strict';
// Commands an instruction file tells the agent to run, checked against what the workspace defines. A command is
// reported only when no manifest anywhere in the workspace defines it.
const fs = require('fs');
const path = require('path');
const { posix } = path;
const { readText, within, MAX_READ } = require('./model');
const { NOT_A_CLAIM, PLACEHOLDER, sentenceAt, closest } = require('./paths');

const CARGO = new Set(('add bench build b check c clean clippy config doc d fetch fix fmt generate-lockfile help info init install locate-project login logout metadata '
	+ 'miri new owner package pkgid publish read-manifest remove rm report run r rustc rustdoc search test t tree uninstall update vendor verify-project version yank').split(' '));
const RUNNERS = new Set(['node', 'bun', 'deno', 'python', 'python3', 'bash', 'sh', 'zsh', 'ruby', 'tsx', 'ts-node']);

async function manifests(root, names) {
	const found = { npm: new Set(), make: new Set(), just: new Set(), task: new Set(), cargo: new Set(), has: {}, open: {} };
	const wanted = /(^|\/)(package\.json|GNUmakefile|[Mm]akefile|[Jj]ustfile|\.justfile|Taskfile(\.dist)?\.ya?ml|\.cargo\/config(\.toml)?)$|\.mk$/;
	const realRoot = await fs.promises.realpath(root).catch(() => root);
	for (const rel of names.filter(name => wanted.test(name)).slice(0, 500)) {
		const real = await fs.promises.realpath(path.join(root, rel)).catch(() => undefined);
		const read = real && within(real, realRoot) ? await readText(real) : undefined;
		if (!read || read.bytes > MAX_READ) {
			continue;
		}
		// The patterns below are quadratic on a line made to be long, and stay inside one line.
		const text = /(^|\/)package\.json$/.test(rel) ? read.text : read.text.replace(/\\\r?\n/g, ' ').split('\n').map(line => line.slice(0, 500)).join('\n');
		const name = posix.basename(rel);
		if (name === 'package.json') {
			found.has.npm = true;
			try {
				Object.keys(JSON.parse(text).scripts ?? {}).forEach(script => found.npm.add(script));
			} catch {
				found.open.npm = true;
			}
		} else if (/makefile$/i.test(name) || name.endsWith('.mk')) {
			found.has.make ||= !name.endsWith('.mk');
			// Includes, pattern rules and computed targets define names that cannot be read off.
			found.open.make ||= /^[ \t]*-?include\s|^[^\t#=\n]*[%$][^=\n]*:(?!=)/m.test(text);
			for (const match of text.matchAll(/^([^\t#:=$%\s][^:=#$%\n]*):(?!=)/gm)) {
				match[1].trim().split(/\s+/).forEach(target => found.make.add(target));
			}
		} else if (/justfile$/i.test(name)) {
			found.has.just = true;
			found.open.just ||= /^[ \t]*(import|mod)\b/m.test(text);
			for (const match of text.matchAll(/^@?([\w-]+)[^:=\n]*:(?!=)|^alias\s+([\w-]+)/gm)) {
				found.just.add(match[1] ?? match[2]);
			}
		} else if (/^Taskfile/.test(name)) {
			found.has.task = true;
			found.open.task ||= /^includes:/m.test(text);
			const block = /^tasks:\s*\n((?:[ \t].*\n?|\s*\n)*)/m.exec(text)?.[1] ?? '';
			const indent = /^([ \t]+)\S/m.exec(block)?.[1];
			for (const match of block.matchAll(/^([ \t]+)["']?([\w:.-]+?)["']?:(\s|$)/gm)) {
				if (match[1] === indent) {
					found.task.add(match[2]);
				}
			}
		} else {
			found.has.cargo = true;
			const section = /^\[alias\]\s*\n((?:(?!\[).*\n?)*)/m.exec(text)?.[1] ?? '';
			for (const match of section.matchAll(/^[ \t]*["']?([\w-]+)["']?[ \t]*=/gm)) {
				found.cargo.add(match[1]);
			}
		}
	}
	return found;
}

const cargoPlugin = (name, env) => [...(env.PATH ?? '').split(path.delimiter), path.join(env.HOME ?? '', '.cargo/bin')]
	.some(dir => dir && fs.existsSync(path.join(dir, `cargo-${name}`)));

const words = text => [...text.matchAll(/\S+/g)].map(match => ({ text: match[0], start: match.index }));

// The simple commands of one line: `{ words }`, stopping at a `cd`, after which nothing relative can be judged.
function simpleCommands(text) {
	const commands = [];
	let current = [];
	for (const word of words(text.replace(/\s#.*$/, ''))) {
		if (/^(&&|\|\||;|\|)$/.test(word.text)) {
			commands.push(current);
			current = [];
		} else {
			current.push(word);
		}
	}
	commands.push(current);
	const cd = commands.findIndex(command => ['cd', 'pushd'].includes(command[0]?.text));
	return { commands: (cd < 0 ? commands : commands.slice(0, cd)).filter(command => command.length), cd: cd >= 0 };
}

// What one command names: a script of a manifest, or a local file.
function reference(command) {
	let parts = command;
	while (parts.length && /^[A-Z_]+=|^(sudo|time|exec|env)$/.test(parts[0].text)) {
		parts = parts.slice(1);
	}
	const [program, ...args] = parts;
	if (!program) {
		return undefined;
	}
	const script = (tool, word) => word && !word.text.startsWith('-') && !word.text.includes('=') && !PLACEHOLDER.test(word.text) && /^[\w:.-]+$/.test(word.text)
		? { tool, name: word.text.replace(/\.$/, ''), start: word.start } : undefined;
	// Options pick another folder or workspace; then the manifest is not knowable.
	const redirected = args.some(arg => /^(-C|--prefix|--cwd|--dir|--filter|-w|--workspace|-f|--file|--justfile|--taskfile|-d|--directory|--manifest-path)(=|$)/.test(arg.text));
	const file = word => word && /\//.test(word.text) && /^\.{0,2}\/?[\w.@-]+(\/[\w.@-]+)+$/.test(word.text) && !PLACEHOLDER.test(word.text)
		? { tool: 'file', name: word.text, start: word.start } : undefined;
	if (program.text.startsWith('./') || program.text.startsWith('../')) {
		return file(program);
	}
	if (['npm', 'pnpm', 'yarn', 'bun'].includes(program.text)) {
		if (redirected) {
			return undefined;
		}
		if (args[0]?.text === 'run') {
			return args[1] && /[./]/.test(args[1].text) && program.text === 'bun' ? file(args[1]) : script('npm', args[1]);
		}
		if (program.text === 'npm' && args[0]?.text === 'test') {
			return script('npm', args[0]);
		}
	}
	if (RUNNERS.has(program.text)) {
		const first = args.find(arg => !arg.text.startsWith('-'));
		return first && EXTENSION.test(first.text) && !args.some(arg => arg.text === '-c' || arg.text === '-m' || arg.text === '-e') ? file(first) : undefined;
	}
	if (redirected) {
		return undefined;
	}
	if (program.text === 'make' || program.text === 'just' || program.text === 'task') {
		return script(program.text, args[0]);
	}
	if (program.text === 'cargo') {
		return script('cargo', args.find(arg => !arg.text.startsWith('+')));
	}
	return undefined;
}

const EXTENSION = /\.(m?[jt]sx?|cjs|py|sh|bash|rb)$/;
const NOUN = { npm: 'package.json script', make: 'Makefile target', just: 'justfile recipe', task: 'Taskfile task', cargo: 'cargo command or alias' };

// All commands of a parsed file, as `{ line, start, end, tool, name }`.
function commandReferences(doc) {
	const found = [];
	const skipped = new Set();
	const sources = [
		...doc.commands,
		...doc.spans.filter(span => /\s/.test(span.text) && !NOT_A_CLAIM.test(sentenceAt(doc.lines[span.line], span.start))).map(span => ({ ...span, block: undefined })),
	];
	for (const source of sources) {
		if (/example|пример/i.test(source.heading ?? '') || skipped.has(source.block)) {
			continue;
		}
		const { commands, cd } = simpleCommands(source.text);
		if (cd && source.block !== undefined) {
			skipped.add(source.block);
		}
		for (const command of commands) {
			const ref = reference(command);
			if (ref) {
				const start = source.start + ref.start;
				found.push({ line: source.line, start, end: start + ref.name.length, tool: ref.tool, name: ref.name });
			}
		}
	}
	return found;
}

// `{ message, suggestion }` for a script nothing defines, undefined otherwise.
function checkScript(ref, found, env) {
	const { tool, name } = ref;
	if (!found.has[tool] || found.open[tool] || found[tool].has(name)) {
		return undefined;
	}
	if (tool === 'cargo' && (CARGO.has(name) || !found.cargo.size || cargoPlugin(name, env))) {
		return undefined;
	}
	if (tool === 'task' && name.includes(':') && found.open.task) {
		return undefined;
	}
	return { message: `No ${NOUN[tool]} "${name}" in this workspace.`, suggestion: closest(name, [...found[tool]]) };
}

module.exports = { manifests, commandReferences, checkScript };
