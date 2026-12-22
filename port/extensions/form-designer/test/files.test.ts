import { expect, mock, test } from 'bun:test';

test('failed background saves leave each unsaved file in a tab without reapplying edits', async () => {
	const saved: string[] = [], opened: string[] = [], errors: string[] = [];
	let applied = 0;
	const document = { uri: { with: ({ path }: { path: string }) => path }, version: 1, positionAt: Number };
	mock.module('vscode', () => ({
		WorkspaceEdit: class { replace() {} },
		Range: class {},
		workspace: {
			openTextDocument: async (uri: string) => ({
				...document, uri, fileName: uri, getText: () => '',
				save: async () => {
					saved.push(uri);
					if (uri === 'Main.h') throw new Error('Write failed');
					return uri !== 'Main.cpp';
				},
			}),
			applyEdit: async () => { applied++; return true; },
		},
		window: {
			tabGroups: { all: [] },
			showTextDocument: async ({ uri }: any, options: any) => { if (options.preview === false) opened.push(uri); },
			showErrorMessage: (message: string) => errors.push(message),
		},
	}));
	const { apply } = require('../files');
	const edits = ['Main.cpp', 'Main.h', 'Other.h'].map(path => ({ path, start: 0, end: 0, text: 'new' }));
	expect(await apply(document, [], edits, 1, edits.map(({ path }) => ({ path, text: '' })))).toBe(true);
	expect(applied).toBe(1);
	expect(saved).toEqual(['Main.cpp', 'Main.h', 'Other.h']);
	expect(opened).toEqual(['Main.cpp', 'Main.h']);
	expect(errors.join(' ')).toContain('Main.cpp');
	expect(errors.join(' ')).toContain('Main.h');
});
