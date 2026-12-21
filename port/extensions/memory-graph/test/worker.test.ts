import { expect, test } from 'bun:test';
const { open } = require('../lib/client');
const model = {
	source: 'frame', partial: false, selected: 1,
	nodes: [{ kind: 'scope', type: 'Locals', root: true }, { kind: 'object', type: 'Alarm' }],
	edges: [{ from: 0, to: 1, label: 'alarm' }],
};

test('the bundled runtime handles a page reload and cancellation without retaining worker state', async () => {
	const cancel = new AbortController();
	const loading = open({ model }, cancel.signal);
	cancel.abort();
	await expect(loading).rejects.toHaveProperty('name', 'AbortError');

	const reader = await open({ model }, new AbortController().signal);
	try {
		const messages: any[] = [];
		await new Promise<void>((resolve, reject) => {
			reader.connect((result: any) => {
				messages.push(result);
				if (messages.length === 3) resolve();
			}, () => reject(new Error('reader stopped')));
			reader.query({ type: 'ready' });
			reader.query({ type: 'select', id: 0 });
			reader.query({ close: true, type: 'open', pid: 22 });
			reader.query({ type: 'ready' });
		});
		expect(messages.map(item => item.scene.id)).toEqual([1, 0, 0]);
		expect(messages[2].scene.outgoing.rows[0].label).toBe('alarm');
	} finally {
		await reader.dispose();
	}
});
