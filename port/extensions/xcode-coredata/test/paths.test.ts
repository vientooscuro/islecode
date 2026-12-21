import { expect, test } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { runInNewContext } from 'node:vm';
import { checkWritePath, insideWorkspace } from '../lib/paths.js';
import { generateEntity } from '../lib/codegen.js';
import { open, plain } from '../lib/model.js';

test('a path counts only when it stays in the workspace after symlinks are resolved', async () => {
	const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-paths-')));
	try {
		mkdirSync(join(dir, 'work/inner'), { recursive: true });
		mkdirSync(join(dir, 'outside'));
		symlinkSync(join(dir, 'outside'), join(dir, 'work/link'));
		const folders = [join(dir, 'work')];
		expect(await insideWorkspace(join(dir, 'work/inner/new.swift'), folders)).toBe(true);
		expect(await insideWorkspace(join(dir, 'work'), folders)).toBe(true);
		expect(await insideWorkspace(join(dir, 'work/link/new.swift'), folders)).toBe(false);
		expect(await insideWorkspace(join(dir, 'work/../outside/x'), folders)).toBe(false);
		expect(await insideWorkspace(join(dir, 'workshop/x'), folders)).toBe(false);
		expect(await insideWorkspace('relative/x', folders)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const model = (attribute: string, custom = '') => `<model type="com.apple.IDECoreDataModeler.DataModel"><entity name="A" representedClassName="A" codeGenerationType="none"><attribute name="${attribute}" attributeType="${custom ? 'Transformable' : 'String'}"${custom ? ` customClassName="${custom}"` : ''}/></entity></model>`;

test('names and types from a model file cannot break out of the generated code', () => {
	expect(() => generateEntity(plain(open(model('x: Int\n}\nfunc evil() {'))), 'A', { language: 'Swift' })).toThrow(/not a name/);
	const swift = generateEntity(plain(open(model('tags', 'Foo; evil()'))), 'A', { language: 'Swift', modelName: 'M\n evil' });
	const text = swift.map(file => file.text).join('\n');
	expect(text).toContain('var tags: NSObject?');
	expect(text).not.toContain('evil');
});

test('a write target is refused when any component below the workspace is a symlink, a dangling one included', async () => {
	const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'coredata-write-')));
	try {
		const work = join(dir, 'work');
		mkdirSync(join(work, 'real'), { recursive: true });
		mkdirSync(join(dir, 'outside'));
		writeFileSync(join(work, 'real/file.swift'), '');
		symlinkSync(join(dir, 'outside'), join(work, 'dirlink'));
		symlinkSync(join(dir, 'outside/missing.swift'), join(work, 'real/dangling.swift'));
		symlinkSync(join(work, 'real/file.swift'), join(work, 'real/inner.swift'));
		const ok = (file: string) => checkWritePath(file, [work]);
		await ok(join(work, 'real/new.swift'));
		await ok(join(work, 'real/file.swift'));
		await expect(ok(join(work, 'real/dangling.swift'))).rejects.toThrow();
		await expect(ok(join(work, 'real/inner.swift'))).rejects.toThrow();
		await expect(ok(join(work, 'dirlink/new.swift'))).rejects.toThrow();
		await expect(ok(join(work, 'real/../../outside/x'))).rejects.toThrow();
		await expect(ok(join(dir, 'outside/x'))).rejects.toThrow();
		await expect(ok('relative')).rejects.toThrow();
		await expect(ok(join(work, 'real/a\0b'))).rejects.toThrow();
		await expect(checkWritePath(join(work, 'real/x'), [])).rejects.toThrow();
		expect(lstatSync(join(work, 'real/dangling.swift')).isSymbolicLink()).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Load both built-ins with Windows paths without replacing the test runner's own path and fs modules.
function windowsPaths() {
	const root = 'C:\\Work\\App';
	const link = root + '\\Link';
	const missing = () => { throw Object.assign(new Error('Not found'), { code: 'ENOENT' }); };
	const modules: Record<string, any> = {
		'node:path': win32,
		'node:fs/promises': {
			async realpath(file: string) {
				if (file === link) return 'D:\\Outside';
				if (file === root || file === root + '\\') return root;
				if (file === root + '\\Views\\Controller.swift') return 'c:\\Work\\App\\Views\\Controller.swift';
				if (['C:\\Work', 'C:\\', 'D:\\'].includes(file)) return file;
				return missing();
			},
			async readlink() { return missing(); },
			async lstat(file: string) {
				if (file === link) return { isSymbolicLink: () => true };
				return missing();
			},
		},
	};
	function load(name: string) {
		const module = { exports: {} as any };
		runInNewContext(readFileSync(join(import.meta.dir, name + '.js'), 'utf8'), { module, require: (id: string) => modules[id] });
		return module.exports;
	}
	const safe = modules['../../xcode/lib/safe'] = load('../../xcode/lib/safe');
	return { root, safe, paths: load('../lib/paths') };
}

test('Windows fsPath in catalogs and Storyboard code must resolve inside the workspace', async () => {
	const { root, safe } = windowsPaths();
	expect(await safe.insideWorkspace(root + '\\Assets.xcassets', [root])).toBe(true);
	expect(await safe.insideWorkspace(root + '\\Views\\Controller.swift', [root + '\\'])).toBe(true);
	expect(safe.projectPath('File.swift', '/App')).toBe('/App/File.swift');
	expect(safe.projectPath('File.swift', root)).toBeUndefined();
	for (const file of ['C:Work\\App', '\\Work\\App', '/Work/App', '\\\\server', 'C:\\Work\\App\\a\0b']) {
		expect(safe.absolutePath(file)).toBeUndefined();
	}
	for (const file of [root + '2\\Outside.swift', root + '\\Link\\Outside.swift', 'D:\\Work\\App\\Other.swift', 'Z:\\Missing']) {
		expect(await safe.insideWorkspace(file, [root])).toBe(false);
	}
	expect(await safe.insideWorkspace(root, ['Work\\App'])).toBe(false);
});

test('Windows fsPath for Core Data allows new model contents and rejects ambiguous or linked paths', async () => {
	const { root, paths } = windowsPaths();
	const write = (file: string) => paths.checkWritePath(file, [root + '\\']);
	await write(root + '\\Shop.xcdatamodeld\\Shop.xcdatamodel\\contents');
	for (const file of [root + '\\Link\\contents', root + '\\a\\..\\contents', root + '2\\contents', 'D:\\Work\\App\\contents', '\\Work\\App\\contents', 'C:Work\\App\\contents']) {
		await expect(write(file)).rejects.toThrow();
	}
});
