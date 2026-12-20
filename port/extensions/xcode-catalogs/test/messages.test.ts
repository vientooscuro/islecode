import { expect, test } from 'bun:test';
import { validateAssetMessage, validateStringsMessage } from '../messages.js';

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

const asset = (message: unknown) => validateAssetMessage(message);

test('accepts well formed asset messages', () => {
	expect(asset({ type: 'addSlot', idiom: 'universal', scale: '2x', ap: ['dark'] })).toEqual({ type: 'addSlot', idiom: 'universal', scale: '2x', ap: ['dark'] });
	expect(asset({ type: 'addSlot', idiom: 'iphone', size: '27.5x27.5', platform: 'ios', ap: [] })).toBeDefined();
	expect(asset({ type: 'removeSlot', index: 0 })).toBeDefined();
	expect(asset({ type: 'pickFile', index: 3 })).toBeDefined();
	expect(asset({ type: 'dropFile', index: 1, name: 'a.png', data: new Uint8Array(4).buffer })).toBeDefined();
	expect(asset({ type: 'dropFile', index: 1, name: 'a.png', data: new Uint8Array(4) })).toBeDefined();
	expect(asset({ type: 'setProp', name: 'template-rendering-intent', value: 'original' })).toBeDefined();
	expect(asset({ type: 'setProp', name: 'preserves-vector-representation', value: true })).toBeDefined();
	expect(asset({ type: 'setColor', index: 0, space: 'srgb', comps: { red: 0, green: 0.5, blue: 1, alpha: 1 } })).toBeDefined();
	expect(asset({ type: 'setColor', index: 0, space: 'gray-gamma-22', comps: { white: 0.5, alpha: 1 } })).toBeDefined();
	expect(asset({ type: 'addColor', ap: ['dark'] })).toBeDefined();
});

test('rejects malformed asset messages and names outside the set folder', () => {
	const bytes = new Uint8Array(4);
	const bad: object[] = [
		{ type: 'setValue', key: 'a', lang: 'en', path: [], value: 'x' },
		{ type: 'removeSlot', index: -1 },
		{ type: 'removeSlot', index: 1.5 },
		{ type: 'removeSlot', index: '1' },
		{ type: 'addSlot', idiom: 'toaster', ap: [] },
		{ type: 'addSlot', idiom: 'iphone', size: '../../x', ap: [] },
		{ type: 'addSlot', idiom: 'iphone', ap: ['dark', 'dark'] },
		{ type: 'addSlot', idiom: 'iphone', ap: ['sepia'] },
		{ type: 'dropFile', index: 0, name: '../evil.png', data: bytes },
		{ type: 'dropFile', index: 0, name: '/etc/passwd', data: bytes },
		{ type: 'dropFile', index: 0, name: 'a.png', data: 'text' },
		{ type: 'dropFile', index: 0, name: 'a.png' },
		{ type: 'setProp', name: 'template-rendering-intent', value: true },
		{ type: 'setProp', name: 'preserves-vector-representation', value: 'true' },
		{ type: 'setProp', name: 'author', value: 'x' },
		{ type: 'setColor', index: 0, space: 'cmyk', comps: { red: 0, green: 0, blue: 0, alpha: 1 } },
		{ type: 'setColor', index: 0, space: 'srgb', comps: { red: 2, green: 0, blue: 0, alpha: 1 } },
		{ type: 'setColor', index: 0, space: 'srgb', comps: { red: 0, green: 0, blue: 0 } },
		{ type: 'setColor', index: 0, space: 'srgb', comps: { white: 0, alpha: 1 } },
		{ type: 'setColor', index: 0, space: 'srgb', comps: { red: 0, green: 0, blue: 0, alpha: 1, extra: 1 } },
		{ type: 'setColor', index: 0, space: 'srgb', comps: { red: NaN, green: 0, blue: 0, alpha: 1 } },
	];
	for (const message of bad) {
		expect(asset(message), JSON.stringify(message)).toBeUndefined();
	}
});
