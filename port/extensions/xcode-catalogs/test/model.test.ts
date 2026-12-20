import { expect, test } from 'bun:test';
import { filterRows, matches, progressOf, rowState } from '../webview/model.js';

const unit = (s: string, v = 'x') => ({ p: [], s, v });
const row = (k: string, l: Record<string, unknown>, more: object = {}) => ({ k, l, ...more });

test('the state of a key', () => {
	expect(rowState(row('a', { en: { u: [unit('translated')] }, ru: { u: [unit('translated')] } }), ['en', 'ru'], 'en')).toBe('translated');
	expect(rowState(row('a', { en: { u: [unit('translated')] } }), ['en', 'ru'], 'en')).toBe('new');
	expect(rowState(row('a', { ru: { u: [unit('needs_review')] } }), ['en', 'ru'], 'en')).toBe('needs_review');
	expect(rowState(row('a', { ru: { u: [unit('needs_review'), unit('new')] } }), ['en', 'ru'], 'en')).toBe('new');
	expect(rowState(row('a', {}, { x: 'stale' }), ['en'], 'en')).toBe('stale');
	expect(rowState(row('a', {}, { nt: true }), ['en', 'ru'], 'en')).toBe('dont_translate');
	expect(rowState(row('a', {}), ['en'], 'en')).toBe('translated');
});

test('progress per language ignores stale and untranslatable keys', () => {
	const rows = [
		row('a', { ru: { u: [unit('translated')] } }),
		row('b', { ru: { u: [unit('new')] } }),
		row('c', {}, { x: 'stale' }),
		row('d', {}, { nt: true }),
		row('e', { ru: { u: [unit('translated'), unit('translated')] } }),
	];
	expect(progressOf(rows, 'ru', 'en')).toEqual({ done: 2, total: 3 });
	expect(progressOf(rows, 'en', 'en')).toEqual({ done: 3, total: 3 });
});

test('text and state filters', () => {
	const rows = [row('save.button', { en: { u: [unit('translated', 'Save')] } }, { c: 'Toolbar' }), row('cancel', { en: { u: [unit('new', 'Abbrechen')] } })];
	expect(matches(rows[0], 'toolbar')).toBe(true);
	expect(matches(rows[1], 'ABBRE')).toBe(true);
	expect(matches(rows[1], 'save')).toBe(false);
	expect(filterRows(rows, { text: 'a', state: 'new' }, ['en'], 'en').map((r: { k: string }) => r.k)).toEqual(['cancel']);
	expect(filterRows(rows, { text: '', state: 'all' }, ['en'], 'en').length).toBe(2);
});
