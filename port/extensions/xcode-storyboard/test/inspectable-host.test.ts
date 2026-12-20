import { expect, mock, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scratch } from './helpers';

const file = (path: string) => ({ scheme: 'file', fsPath: path, path });
const folder = { uri: file('/') };
const workspace = {
	isTrusted: false,
	textDocuments: [] as any[],
	uris: [] as ReturnType<typeof file>[],
	getWorkspaceFolder: () => folder,
	findFiles: async () => workspace.uris,
};
mock.module('vscode', () => ({
	workspace, Uri: { file },
	Range: class {},
	WorkspaceEdit: class { replace() {} },
}));
const { inspectables, applyAll } = await import('../code.js');

test('a local class includes extensions, omits conflicting keys and never reads an escaped path', async () => {
	const temp = scratch();
	try {
		const root = join(temp.dir, 'App');
		mkdirSync(root);
		folder.uri = file(root);
		const main = file(temp.write('App/Main.storyboard', ''));
		const swift = file(temp.write('App/Badge.swift', 'class Badge: UIView { @IBInspectable var dotSize: CGFloat = 8 }'));
		const more = file(temp.write('App/More.swift', 'extension Badge { @IBInspectable var title: String { get { "" } set { } } }'));
		const outside = temp.write('External.swift', 'class Badge { @IBInspectable var hiddenValue: CGFloat = 1 }');
		const link = join(root, 'Alias.swift');
		symlinkSync(outside, link);
		workspace.uris = [swift, more, file(link)];
		const abort = new AbortController();
		expect(await inspectables('Badge', main, abort.signal)).toEqual([]);
		workspace.isTrusted = true;
		expect(await inspectables('Badge', main, abort.signal)).toEqual([{ name: 'dotSize', type: 'number' }, { name: 'title', type: 'string' }]);
		workspace.textDocuments = [{ uri: swift, isDirty: true, getText: () => 'class Badge { @IBInspectable var tint: UIColor? }' }];
		writeFileSync(join(root, 'Override.h'), '@interface Badge (Overload)\n@property IBInspectable BOOL title;\n@end');
		workspace.uris.push(file(join(root, 'Override.h')));
		expect(await inspectables('Badge', main, abort.signal)).toEqual([{ name: 'tint', type: 'color' }]);
		abort.abort();
		expect(await inspectables('Badge', main, abort.signal)).toEqual([]);
	} finally {
		temp.remove();
	}
});

test('a changed class invalidates both halves of a connection without writing either file', async () => {
	const temp = scratch();
	try {
		folder.uri = file(temp.dir);
		workspace.isTrusted = true;
		const path = temp.write('Badge.swift', 'class Badge {}');
		const document = { version: 7, uri: file(temp.write('App.storyboard', '')), positionAt: (n: number) => n };
		const files = [{ path, text: 'class Badge {}' }];
		const edits = [{ path, start: 13, end: 13, text: '\n' }];
		let writes = 0;
		let source = 'class Edited {}';
		Object.assign(workspace, {
			openTextDocument: async () => ({ version: 3, positionAt: (n: number) => n, getText: () => source }),
			applyEdit: async () => { writes++; return true; },
		});
		expect(await applyAll(document, [], edits, files)).toBe(false);
		expect(writes).toBe(0);
		source = files[0].text;
		expect(await applyAll(document, [], edits, files)).toBe(true);
		expect(writes).toBe(1);
	} finally {
		temp.remove();
	}
});
