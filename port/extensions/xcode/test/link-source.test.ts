import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { reset, state, vscode } from './vscode-mock';

mock.module('vscode', () => vscode);
const { identifier, locate, anchor } = require('../lib/link-source');
const { register } = require('../reports');
let root: string, disposables: any[] = [];
const restored: (() => void)[] = [];
function replace(object: any, key: string, value: any) {
	const before = object[key];
	object[key] = value;
	restored.push(() => before === undefined ? delete object[key] : object[key] = before);
}
const files: string[] = [];
function add(name: string, text: string) {
	const file = join(root, name);
	mkdirSync(join(file, '..'), { recursive: true });
	writeFileSync(file, text);
	files.push(file);
	return file;
}

beforeEach(() => {
	reset();
	files.length = 0;
	root = realpathSync(mkdtempSync(join(tmpdir(), 'link-source-')));
	replace(vscode.workspace, 'findFiles', async (glob: string, _: string, max: number) => {
		const base = /^\*\*\/(.+)\.\{/.exec(glob)![1];
		return files.filter(file => basename(file).startsWith(base + '.')).slice(0, max).map(fsPath => ({ fsPath }));
	});
});
afterEach(() => {
	disposables.splice(0).forEach(item => item.dispose());
	restored.splice(0).reverse().forEach(fn => fn());
	rmSync(root, { recursive: true, force: true });
});

test('identifier is the word a source uses', () => {
	const words = {
		'_missing_c': 'missing_c', '_OBJC_CLASS_$_Gone': 'Gone', 'Foo.bar() -> Swift.Int': 'bar',
		'Kit.Loader.init(url: Foundation.URL) -> Kit.Loader': 'Loader', 'Kit.Loader.count.getter : Swift.Int': 'count',
		'(extension in Kit):Swift.String.trimmed() -> Swift.String': 'trimmed', 'type metadata accessor for Kit.Loader': 'Loader', 'ns::Foo::bar(int)': 'bar',
	};
	for (const [symbol, word] of Object.entries(words)) expect(identifier(symbol)).toBe(word);
});

test('the place is the use, not the declaration or a comment', async () => {
	add('App/Tally.m', '#import "Tally.h"\nextern void missing_c(void);\n// missing_c is gone\nvoid run(void) { missing_c(); }\n');
	expect(await locate({ kind: 'undefined', name: '_missing_c', objects: [{ name: 'Tally.o' }] }, [root])).toEqual({ root: 0, relative: 'App/Tally.m', line: 4, column: 18 });
	const hashed = 'Tally-0123456789abcdef0123456789abcdef.o';
	expect(await locate({ kind: 'undefined', name: '_unseen', objects: [{ name: hashed }] }, [root])).toMatchObject({ relative: 'App/Tally.m', line: 1 });
});

test('two sources of one name are not guessed between, and a name with glob characters is not searched', async () => {
	add('A/Item.swift', 'gone()');
	add('B/Item.swift', 'gone()');
	expect(await locate({ kind: 'undefined', name: '_gone', objects: [{ name: 'Item.o' }, { name: '{a,b}*.o' }] }, [root])).toBeUndefined();
});

test('a library built elsewhere is not taken for a source of the same name', async () => {
	add('App/Utils.swift', 'func helper() {}\n');
	const link = { kind: 'undefined', name: '_vendorOnly', objects: [{ name: 'Utils.o', library: 'libVendor.a' }] };
	expect(await locate(link, [root])).toBeUndefined();
	expect(await locate({ ...link, name: '_helper' }, [root])).toMatchObject({ relative: 'App/Utils.swift', line: 1 });
});

test('many symbols of one object search the workspace once', async () => {
	add('App/Tally.m', 'run();\n');
	const find = vscode.workspace.findFiles as any, search = mock(find);
	replace(vscode.workspace, 'findFiles', search);
	const sources = new Map();
	for (let i = 0; i < 50; i++) await locate({ kind: 'undefined', name: `_s${i}`, objects: [{ name: 'Tally.o' }] }, [root], sources);
	expect(search).toHaveBeenCalledTimes(1);
});

test('a missing library is anchored at its line of the project file', async () => {
	add('App.xcodeproj/project.pbxproj', '// !$*UTF8*$!\n{\n\tOTHER_LDFLAGS = "-lnope";\n}\n');
	expect(await anchor({ kind: 'missing', name: 'nope' }, join(root, 'App.xcodeproj'), [root])).toMatchObject({ relative: 'App.xcodeproj/project.pbxproj', line: 3 });
	expect(await anchor({ kind: 'undefined', name: '_nope' }, join(root, 'App.xcodeproj'), [root])).toMatchObject({ line: 1 });
});

const undefinedLines = (symbol: string, object: string) => ['Undefined symbols for architecture arm64:', `  "${symbol}", referenced from:`, `      _run in ${object}`, 'ld: symbol(s) not found for architecture arm64'];
function reports() {
	const published = new Map<string, any[]>();
	replace(vscode.languages, 'createDiagnosticCollection', () => ({ set: (uri: any, items: any[]) => published.set(uri.fsPath, items), clear: () => published.clear() }));
	state.folders = [{ uri: { scheme: 'file', fsPath: root } }];
	const container = { path: join(root, 'App.xcodeproj'), name: 'App' };
	const env: any = { context: { extensionUri: vscode.Uri.file('/ext') }, containers: [container], container, running: new Set() };
	disposables = register(env);
	return { env, published };
}
async function until(check: () => boolean) {
	for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
	expect(check()).toBe(true);
}

test('Problems gets the use of the symbol, and the project file when no source answers', async () => {
	const source = add('App/Tally.m', 'void run(void) { missing_c(); }\n');
	const project = add('App.xcodeproj/project.pbxproj', '{}\n');
	const { env, published } = reports();
	const run = env.reports.start({ action: 'build' });
	for (const line of [...undefinedLines('_missing_c', 'Tally.o'), ...undefinedLines('_elsewhere', 'Unknown.o')]) run.line(line);
	run.finish({ code: 1 });
	await until(() => published.has(source) && published.has(project));
	expect(published.get(source)).toMatchObject([{ severity: 0, range: { startLine: 0, startCharacter: 17 } }]);
	expect(published.get(source)![0].message).toStartWith('Undefined symbol: missing_c, used by run in Tally.o.');
	expect(published.get(project)![0].message).toStartWith('Undefined symbol: elsewhere');
	const tree = state.treeViews.get('rscode.xcode.issues').treeDataProvider;
	const [unknown, file] = tree.getChildren(tree.getChildren()[0]);
	expect(unknown.item.description).toBe('');
	expect(file.item.label).toBe('Tally.m');
	expect(tree.getChildren(file).map((item: any) => item.item.description)).toEqual(['1:18']);
});

test('an answer that arrives after a new build began is dropped', async () => {
	const source = add('App/Tally.m', 'missing_c();\n');
	const asked = Promise.withResolvers<void>(), answer = Promise.withResolvers<any[]>();
	replace(vscode.workspace, 'findFiles', () => (asked.resolve(), answer.promise));
	const { env, published } = reports();
	const run = env.reports.start({ action: 'build' });
	for (const line of undefinedLines('_missing_c', 'Tally.o')) run.line(line);
	run.finish({ code: 1 });
	await asked.promise;
	env.reports.start({ action: 'build' }).finish({ code: 0 });
	answer.resolve([{ fsPath: source }]);
	await new Promise(resolve => setTimeout(resolve, 50));
	expect(published.size).toBe(0);
	expect(state.contextKeys.get('rscode.xcode.issueCounts')).toEqual({ errors: 0, warnings: 0 });
});
