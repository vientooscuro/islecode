import { expect, test } from 'bun:test';
const { readHierarchy } = require('../lib/hierarchy-model');
const { dumpThroughDebugger, dumpExpression, dlopenExpression, resultNumber, assertPath } = require('../lib/debugger-eval');

const sample = { app: 'a.b', screen: { width: 402, height: 874, scale: 3 }, windows: [{ id: 0, kind: 'view', class: 'UIWindow', address: '0x1', frame: [0, 0, 402, 874], windowFrame: [0, 0, 402, 874], image: '0.png', children: [{ id: 1, class: 'UILabel', frame: [1, 2, 3, 4], image: '../evil.png', properties: [{ name: 'text', value: 'hi' }, 7], constraints: [{ description: 'c', active: false }], children: [] }] }] };

test('a hierarchy becomes a flat checked list', () => {
	const model = readHierarchy(sample);
	expect(model.nodes.map(node => [node.class, node.parent, node.depth])).toEqual([['UIWindow', -1, 0], ['UILabel', 0, 1]]);
	expect(model.nodes[0].image).toBe('0.png');
	expect(model.nodes[1].image).toBeUndefined();
	expect(model.nodes[1].properties).toEqual([{ name: 'text', value: 'hi' }]);
	expect(model.nodes[1].constraints[0].active).toBe(false);
	expect(model.roots).toEqual([0]);
});

test('hostile input is bounded', () => {
	expect(() => readHierarchy('x')).toThrow();
	let deep: any = { class: 'V' };
	const root = deep;
	for (let i = 0; i < 100000; i++) {
		deep.children = [{ class: 'V' }];
		deep = deep.children[0];
	}
	expect(readHierarchy({ windows: [root] }).nodes.length).toBeLessThanOrEqual(301);
	const wide = { windows: [{ class: 'W', children: Array.from({ length: 20000 }, () => ({ class: 'V' })) }] };
	expect(readHierarchy(wide).nodes.length).toBeLessThanOrEqual(8000);
	const weird = readHierarchy({ windows: [{ class: 5, frame: [1, 'a', 3, 4], alpha: 'x', address: '0xZZ', children: 'no' }] });
	expect(weird.nodes[0]).toMatchObject({ class: '?', frame: [0, 0, 0, 0], alpha: 1, address: undefined, childCount: 0 });
});

test('expressions refuse paths that could break out', () => {
	expect(dumpExpression('/tmp/rsh-abc')).toBe('`expression -l objc -- (const char *)RSInspectorDump("/tmp/rsh-abc")');
	for (const bad of ['/tmp/a"b', '/tmp/../x', 'rel', '/tmp/a\nb', '/tmp/a";system("x")']) {
		expect(() => assertPath(bad)).toThrow();
	}
	expect(dlopenExpression('/s/kit.dylib')).toContain('dlopen("/s/kit.dylib", 2)');
	expect(resultNumber('(int) $0 = 1')).toBe(1);
	expect(resultNumber('(void *) $1 = 0x0000000102030405')).toBe(0x102030405);
	expect(resultNumber('error')).toBeUndefined();
});

function fakeSession(answers: string[], stopped: boolean) {
	const calls: string[] = [];
	let running = !stopped;
	return {
		calls,
		async customRequest(command: string, args: any) {
			calls.push(command);
			if (command === 'threads') { if (running) throw new Error('notStopped'); return { threads: [{ id: 2, name: 'Thread 2' }, { id: 1, name: 'Thread 1' }] }; }
			if (command === 'stackTrace') { if (running) throw new Error('running'); return { stackFrames: [{ id: 77 }] }; }
			if (command === 'pause') { running = false; return {}; }
			if (command === 'continue') { running = true; return {}; }
			if (command === 'evaluate') { calls.push(`${args.frameId}:${args.expression.slice(0, 40)}`); return { result: answers.shift() }; }
			return {};
		},
	};
}

test('a paused app is evaluated on the main thread and left paused', async () => {
	const session = fakeSession(['(int) $0 = 1', '(const char *) $1 = 0x0000000100000010 "/tmp/rsh-1/hierarchy.json"'], true);
	const result = await dumpThroughDebugger(session, '/tmp/rsh-1');
	expect(result).toEqual({ file: '/tmp/rsh-1/hierarchy.json' });
	expect(session.calls).not.toContain('pause');
	expect(session.calls).not.toContain('continue');
	expect(session.calls.some(call => call.startsWith('77:'))).toBe(true);
});

test('a running app is paused only to load the kit and ask; the dump runs after it continues', async () => {
	const session = fakeSession(['(int) $0 = 0', '(void *) $1 = 0x0000000100000001', '(int) $2 = 1'], false);
	const waited: string[] = [];
	const result = await dumpThroughDebugger(session, '/tmp/rsh-2', { loadKit: async () => '/s/kit.dylib', wait: async () => {}, waitForFile: async (file: string) => (waited.push(file), file) });
	expect(result.file).toBe('/tmp/rsh-2/hierarchy.json');
	expect(waited).toEqual(['/tmp/rsh-2/hierarchy.json']);
	expect(session.calls.filter(call => call === 'pause' || call === 'continue')).toEqual(['pause', 'continue']);
});

test('declining the library leaves the app as it was', async () => {
	const session = fakeSession(['(int) $0 = 0'], false);
	expect(await dumpThroughDebugger(session, '/tmp/rsh-3', { loadKit: async () => undefined, wait: async () => {} })).toEqual({ declined: true });
	expect(session.calls.at(-1)).toBe('continue');
});
