import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits } from '../json.js';
import { createStringsSession } from '../session.js';

const basic = readFileSync(join(import.meta.dir, 'fixtures/basic.xcstrings'), 'utf8');

function setup(initial = basic) {
	const state = { text: initial, version: 1, posted: [] as any[], errors: [] as string[], opened: 0 };
	const host = {
		getText: () => state.text,
		getVersion: () => state.version,
		post: (message: unknown) => state.posted.push(message),
		applyEdits: async (edits: any[], version: number) => {
			if (version !== state.version) return false;
			state.text = applyEdits(state.text, edits);
			state.version++;
			session.documentChanged();
			return true;
		},
		showError: (message: string) => state.errors.push(message),
		openText: () => void state.opened++,
	};
	const session = createStringsSession(host);
	return { state, session };
}

test('ready sends the catalog in chunks', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	expect(state.posted[0]).toMatchObject({ type: 'init', source: 'en', languages: ['en', 'ru'], count: 8 });
	expect(state.posted.filter(m => m.type === 'rows').flatMap(m => m.rows).length).toBe(8);
});

test('an edit becomes a patch with only the changed key', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'setValue', key: 'Apply "filter"', lang: 'ru', path: [], value: 'Новое' });
	expect(state.posted.length).toBe(1);
	const patch = state.posted[0];
	expect(patch.type).toBe('patch');
	expect(patch.rows.map((r: any) => r.k)).toEqual(['Apply "filter"']);
	expect(patch.remove).toEqual([]);
	expect(patch.order).toBeUndefined();
	expect(patch.rows[0].l.ru.u[0].v).toBe('Новое');
});

test('adding and deleting a key sends the order', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'addKey', key: 'new.key' });
	expect(state.posted[0].order).toContain('new.key');
	expect(state.posted[0].rows.map((r: any) => r.k)).toEqual(['new.key']);
	state.posted.length = 0;
	await session.onMessage({ type: 'deleteKey', key: 'old.key' });
	expect(state.posted[0].remove).toEqual(['old.key']);
});

test('an external change is a patch too, and invalid JSON an error that leaves the file alone', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	state.text = state.text.replace('"Old"', '"Older"');
	state.version++;
	session.documentChanged();
	expect(state.posted[0].rows.map((r: any) => r.k)).toEqual(['old.key']);
	state.posted.length = 0;
	const before = state.text;
	state.text = '{ "strings": { "a": {}, }';
	state.version++;
	session.documentChanged();
	expect(state.posted[0]).toMatchObject({ type: 'error' });
	expect(state.posted[0].message).toMatch(/line 1/);
	await session.onMessage({ type: 'deleteKey', key: 'a' });
	expect(state.text).toBe('{ "strings": { "a": {}, }');
	expect(state.errors.length).toBe(1);
	expect(before).not.toBe(state.text);
	state.text = basic;
	state.version++;
	state.posted.length = 0;
	session.documentChanged();
	expect(state.posted[0].type).toBe('init');
});

test('bad messages change nothing', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'setValue', key: 'a', lang: '../..', path: [], value: 'x' });
	await session.onMessage('deleteKey');
	await session.onMessage({ type: 'deleteKey', key: 'does.not.exist' });
	expect(state.text).toBe(basic);
	expect(state.errors.length).toBe(3);
});

test('a language with no keys yet stays in the list', async () => {
	const { state, session } = setup(readFileSync(join(import.meta.dir, 'fixtures/empty.xcstrings'), 'utf8'));
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'addLanguage', lang: 'de' });
	const languages = state.posted.filter(m => m.languages).at(-1).languages;
	expect(languages).toEqual(['en', 'de']);
});

test('open as text asks the host', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'openText' });
	expect(state.opened).toBe(1);
});
