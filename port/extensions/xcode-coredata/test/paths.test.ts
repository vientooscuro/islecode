import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { insideWorkspace } from '../lib/paths.js';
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
