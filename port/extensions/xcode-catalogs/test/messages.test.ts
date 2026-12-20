import { expect, test } from 'bun:test';
import { validateStringsMessage } from '../messages.js';

const ok = (message: unknown) => validateStringsMessage(message);

test('accepts each well formed message and keeps only its fields', () => {
	expect(ok({ type: 'ready' })).toEqual({ type: 'ready' });
	expect(ok({ type: 'setValue', key: 'a', lang: 'pt-BR', path: ['plural', 'one'], value: 'x', extra: 1 })).toEqual({ type: 'setValue', key: 'a', lang: 'pt-BR', path: ['plural', 'one'], value: 'x' });
	expect(ok({ type: 'setValue', key: 'a', lang: 'zh-Hans', path: ['device', 'iphone', 'plural', 'other'], value: '' })).toBeDefined();
	expect(ok({ type: 'setState', key: 'a', lang: 'en', path: [], state: 'needs_review' })).toBeDefined();
	expect(ok({ type: 'setComment', key: 'a', comment: '' })).toBeDefined();
	expect(ok({ type: 'setShouldTranslate', key: 'a', value: false })).toBeDefined();
	expect(ok({ type: 'setExtraction', key: 'a', value: 'stale' })).toBeDefined();
	expect(ok({ type: 'addKey', key: 'a', comment: 'c' })).toBeDefined();
	expect(ok({ type: 'deleteKey', key: 'a' })).toBeDefined();
	expect(ok({ type: 'addLanguage', lang: 'de' })).toBeDefined();
	expect(ok({ type: 'addPlural', key: 'a', lang: 'en' })).toBeDefined();
	expect(ok({ type: 'addCase', key: 'a', lang: 'en', path: ['device', 'mac', 'plural'], name: 'few' })).toBeDefined();
	expect(ok({ type: 'openText' })).toBeDefined();
});

test('rejects what is not a message', () => {
	for (const bad of [undefined, null, 1, 'ready', [], [{ type: 'ready' }], {}, { type: 1 }, { type: 'nope' }, { type: '__proto__' }, { type: 'constructor' }]) {
		expect(ok(bad), JSON.stringify(bad)).toBeUndefined();
	}
});

test('rejects malformed fields', () => {
	const bad: object[] = [
		{ type: 'setValue', key: 1, lang: 'en', path: [], value: 'x' },
		{ type: 'setValue', key: '', lang: 'en', path: [], value: 'x' },
		{ type: 'setValue', key: 'a', lang: '../x', path: [], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'e n', path: [], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: 'plural', value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: ['plural'], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: ['plural', 'lots'], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: ['plural', 'one', 'plural', 'one'], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: ['plural', 'one', 'device', 'mac'], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: ['device', '__proto__'], value: 'x' },
		{ type: 'setValue', key: 'a', lang: 'en', path: [], value: 5 },
		{ type: 'setValue', key: 'a', lang: 'en', path: [], value: 'x'.repeat(200001) },
		{ type: 'setValue', key: 'x'.repeat(5000), lang: 'en', path: [], value: 'x' },
		{ type: 'setState', key: 'a', lang: 'en', path: [], state: 'stale' },
		{ type: 'setShouldTranslate', key: 'a', value: 'false' },
		{ type: 'setExtraction', key: 'a', value: 'whatever' },
		{ type: 'addCase', key: 'a', lang: 'en', path: ['plural', 'one'], name: 'few' },
		{ type: 'addCase', key: 'a', lang: 'en', path: ['device'], name: 'few' },
		{ type: 'addCase', key: 'a', lang: 'en', path: ['plural'], name: 'iphone' },
		{ type: 'addLanguage' },
	];
	for (const message of bad) {
		expect(ok(message), JSON.stringify(message)).toBeUndefined();
	}
});
