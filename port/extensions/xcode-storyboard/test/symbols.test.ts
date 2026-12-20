import { expect, test } from 'bun:test';
import { createSymbolLoader } from '../lib/symbols.js';

const star = { name: 'star', png: 'iVBORw0KGgoAAAA', width: 17, height: 17 };
test.skipIf(process.platform !== 'darwin')('loads only trusted system names, batches duplicates and accepts only requested masks', async () => {
	const requests: string[][] = [];
	let trusted = false;
	const loader = createSymbolLoader(() => trusted, async (names: string[]) => {
		requests.push(names);
		return [star, { ...star, name: 'square' }, { ...star, png: 'https://example.org' }];
	});
	expect(await loader.load(['star'])).toEqual([]);
	trusted = true;
	expect(await loader.load(['star', 'star', '/tmp/other', 'bad name', 'x'.repeat(129)])).toEqual([star]);
	expect(await loader.load(['star'])).toEqual([star]);
	expect(requests).toEqual([['star']]);
	loader.dispose();
	expect(await loader.load(['star'])).toEqual([]);
});

test.skipIf(process.platform !== 'darwin')('a newer symbol request or closing the editor stops outstanding work', async () => {
	const pending: AbortSignal[] = [];
	const loader = createSymbolLoader(() => true, (_: string[], signal: AbortSignal) => new Promise(resolve => {
		pending.push(signal);
		signal.addEventListener('abort', () => resolve([star]));
	}));
	const previous = loader.load(['star']);
	await Promise.resolve();
	const current = loader.load(['circle']);
	expect(await previous).toEqual([]);
	loader.dispose();
	expect(await current).toEqual([]);
	expect(pending.map(s => s.aborted)).toEqual([true, true]);
});
