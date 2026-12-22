'use strict';
// Where in the workspace a link error comes from. ld names an object file, never a source: `Tally.o` was compiled from
// the one source called Tally. Two sources of that name are not told apart, so then there is no answer.
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { insideWorkspace } = require('./safe');
const { sourceAt } = require('./report-log');

const EXTENSIONS = '{swift,m,mm,c,cc,cpp,cxx}';
const EXCLUDE = '**/{.build,build,DerivedData,SourcePackages,node_modules}/**';
const MAX_BYTES = 2 * 1024 * 1024;
const DECLARATION = /^\s*(?:extern\b|@class\b|@interface\b|@protocol\b|import\b|#|@_silgen_name)/;

/** The word a source spells the symbol with: `Kit.Loader.load(from: Swift.Int) -> ()` is `load`. */
function identifier(symbol) {
	const objc = /^_OBJC_(?:META)?CLASS_\$_(\w+)$/.exec(symbol)?.[1] ?? /^_OBJC_IVAR_\$_\w+\.(\w+)$/.exec(symbol)?.[1];
	if (objc) return objc;
	if (/^_\w+$/.test(symbol)) return symbol.slice(1);
	const words = symbol.replace(/\(extension in \w+\):/g, '').split('(')[0].split(' : ')[0]
		.replace(/\.(?:getter|setter|modify|read|unsafeMutableAddressor)$/, '').match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? [];
	return words.findLast(word => !/^(?:__allocating_init|init|deinit|__deallocating_deinit)$/.test(word));
}

/** The source `object` was compiled from, when the workspace has exactly one of that name. */
async function sourceOf(object, roots) {
	// A Swift file whose name a module has twice gets a hash in the name of its object.
	const base = object.replace(/\.o$/, '').replace(/-[0-9a-f]{32}$/, '');
	if (base === object || !/^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_+. -]*$/u.test(base)) return;
	const found = (await vscode.workspace.findFiles(`**/${base}.${EXTENSIONS}`, EXCLUDE, 2))
		.map(uri => uri.fsPath).filter(file => path.parse(file).name === base);
	if (found.length === 1 && await insideWorkspace(found[0], roots)) return found[0];
}

async function readText(file) {
	const stat = await fs.stat(file);
	return stat.isFile() && stat.size <= MAX_BYTES ? fs.readFile(file, 'utf8') : '';
}

/** The first line that uses `word`; one that only declares or mentions it in a comment counts when nothing else does. */
function lineOf(text, word, boundary = '[\\p{L}\\p{N}_]') {
	const pattern = new RegExp(`(?<!${boundary})${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!${boundary})`, 'u');
	let fallback;
	for (const [index, line] of text.split('\n').entries()) {
		const at = line.search(pattern);
		if (at === -1) continue;
		const place = { line: index + 1, column: at + 1 };
		const comment = line.indexOf('//');
		if (!DECLARATION.test(line) && (comment === -1 || comment > at)) return place;
		fallback ??= place;
	}
	return fallback;
}

/**
 * The place in a source that needs the symbol, or defines it a second time. `sources` keeps what was found for an object:
 * a missing framework leaves hundreds of symbols, all used by the same few objects.
 */
async function locate(link, roots, sources = new Map()) {
	const word = identifier(link.name);
	let first;
	// The last object of a duplicate is the one added later.
	for (const object of link.kind === 'duplicate' ? [...link.objects].reverse() : link.objects) {
		const { name, library } = object;
		if (!sources.has(name)) {
			sources.set(name, sourceOf(name, roots).then(async file => file && { file, text: await readText(file) }).catch(() => undefined));
		}
		const { file, text } = await sources.get(name) ?? {};
		if (!file) continue;
		const place = word && lineOf(text, word);
		if (place) return sourceAt(roots, file, place.line, place.column);
		// A library built elsewhere can have a file of the same name. Only the symbol itself proves it is this one.
		if (!library) first ??= sourceAt(roots, file, 1, 1);
	}
	return first;
}

/** The project file, so that an error no source answers for is in Problems too: at the library's own line if it has one. */
async function anchor(link, project, roots) {
	const file = path.join(project, 'project.pbxproj');
	if (!await insideWorkspace(file, roots)) return;
	const text = await readText(file).catch(() => undefined);
	if (text === undefined) return;
	const place = link.kind === 'missing' && (lineOf(text, `-l${link.name}`) ?? lineOf(text, link.name));
	return sourceAt(roots, file, place?.line ?? 1, place?.column ?? 1);
}

module.exports = { anchor, identifier, lineOf, locate, sourceOf };
