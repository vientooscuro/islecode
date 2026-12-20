import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
	const session = fakeSession(['(int) $0 = 0', '(void *) $1 = 0x0000000100000001', '(int) $2 = 1', '(int) $3 = 1'], false);
	const waited: string[] = [];
	const result = await dumpThroughDebugger(session, '/tmp/rsh-2', { loadKit: async () => '/s/kit.dylib', wait: async () => {}, waitForFile: async (file: string) => (waited.push(file), file) });
	expect(result.file).toBe('/tmp/rsh-2/hierarchy.json');
	expect(waited).toEqual(['/tmp/rsh-2/hierarchy.json']);
	expect(session.calls.filter(call => call === 'pause' || call === 'continue')).toEqual(['pause', 'continue']);
});

test('a launch pause in dyld is resumed before evaluating anything in the app', async () => {
	const fake = fakeSession(['(int) $0 = 1', '(int) $1 = 1'], false);
	const request = fake.customRequest.bind(fake);
	let starting = true;
	fake.customRequest = async (command: string, args: any) => {
		const reply = await request(command, args);
		if (command === 'stackTrace') {
			const stackFrames = (starting ? ['mach_o::Header::dylibInfo', 'dyld4::JustInTimeLoader::loadDependents'] :
				['mach_msg2_trap', 'UIApplicationMain', 'start_sim', 'start']).map((name, id) => ({ name, id }));
			starting = false;
			return { stackFrames };
		}
		return reply;
	};
	const result = await dumpThroughDebugger(fake, '/tmp/rsh-ready', { wait: async () => {}, waitForFile: async (path: string) => path });
	expect(result.file).toBe('/tmp/rsh-ready/hierarchy.json');
	expect(fake.calls.filter(call => ['pause', 'continue', 'evaluate'].includes(call))).toEqual(['pause', 'continue', 'pause', 'evaluate', 'evaluate', 'continue']);
});

test('a manual simulator pause remains stopped after the inspector reads it', async () => {
	const fake = fakeSession(['(int) $0 = 1', '(const char *) $1 = "/tmp/rsh-pause/hierarchy.json"'], true);
	const getStop = () => ({ reason: 'exception', description: 'signal SIGSTOP' });
	expect(await dumpThroughDebugger(fake, '/tmp/rsh-pause', { getStop })).toEqual({ file: '/tmp/rsh-pause/hierarchy.json' });
	expect(fake.calls).not.toContain('continue');
});

test('a user breakpoint reached between loader checks becomes the paused inspection target', async () => {
	const fake = fakeSession(['(int) $0 = 1', '(const char *) $1 = "/tmp/rsh-launch/hierarchy.json"'], false);
	const request = fake.customRequest.bind(fake);
	let breakpoint = false;
	fake.customRequest = async (command: string, args: any) => {
		if (command === 'continue') { fake.calls.push(command); breakpoint = true; return {}; }
		const reply = await request(command, args);
		if (command === 'stackTrace') return { stackFrames: [{ id: 77, name: breakpoint ? 'viewDidAppear' : 'dyld4::Loader::load' }] };
		return reply;
	};
	const getStop = () => breakpoint ? { reason: 'breakpoint' } : undefined;
	expect(await dumpThroughDebugger(fake, '/tmp/rsh-launch', { getStop, wait: async () => {} })).toEqual({ file: '/tmp/rsh-launch/hierarchy.json' });
	expect(fake.calls.filter(call => call === 'pause' || call === 'continue')).toEqual(['pause', 'continue']);
});

test('a loader breakpoint and an unexpected signal are never resumed by hierarchy inspection', async () => {
	const session = fakeSession([], true);
	const request = session.customRequest.bind(session);
	session.customRequest = async (command: string, args: any) => command === 'stackTrace'
		? { stackFrames: [{ id: 1, name: 'dyld4::Loader::runInitializers' }] } : request(command, args);
	await expect(dumpThroughDebugger(session, '/tmp/rsh-wait')).rejects.toThrow(/initializ|load/i);
	expect(session.calls).not.toContain('continue');
	expect(session.calls).not.toContain('evaluate');
	const crashed = fakeSession([], false);
	const getStop = () => crashed.calls.includes('pause') ? { reason: 'exception', description: 'signal SIGABRT' } : undefined;
	await expect(dumpThroughDebugger(crashed, '/tmp/rsh-signal', { getStop, wait: async () => {} })).rejects.toThrow(/signal|exception/i);
	expect(crashed.calls).not.toContain('continue');
	expect(crashed.calls).not.toContain('evaluate');
});

test('an interrupted or partially loaded kit does not receive a request even when its symbols are visible', async () => {
	for (const answers of [['(int) $0 = -1'], ['(int) $0 = 0', '(void *) $1 = 0x01020304', '(int) $2 = -1'], ['error: Expression execution was interrupted']]) {
		const session = fakeSession([...answers], false);
		const load: number[] = [];
		await expect(dumpThroughDebugger(session, '/tmp/rsh-not-ready', { loadKit: async () => { load.push(1); return '/s/kit.dylib'; }, wait: async () => {} })).rejects.toThrow(/inspector|restart/i);
		expect(load.length).toBe(answers.length === 3 ? 1 : 0);
		expect(session.calls.filter(call => call === 'evaluate').length).toBe(answers.length);
		expect(session.calls.at(-1)).toBe('continue');
	}
});

test('declining the library leaves the app as it was', async () => {
	const session = fakeSession(['(int) $0 = 0'], false);
	expect(await dumpThroughDebugger(session, '/tmp/rsh-3', { loadKit: async () => undefined, wait: async () => {} })).toEqual({ declined: true });
	expect(session.calls.at(-1)).toBe('continue');
});

test('an error while entering the main thread resumes only a pause made by the inspector', async () => {
	const calls: string[] = [];
	const request = async (command: string) => {
		calls.push(command);
		if (command === 'threads') throw new Error('notStopped');
	};
	await expect(dumpThroughDebugger({ customRequest: request }, '/tmp/rsh-4', { settleMs: 0 })).rejects.toThrow('did not stop');
	expect(calls).toEqual(['threads', 'pause', 'continue']);
	calls.length = 0;
	const notRunning = async (command: string) => {
		calls.push(command);
		throw new Error('No adapter');
	};
	await expect(dumpThroughDebugger({ customRequest: notRunning }, '/tmp/rsh-4')).rejects.toThrow('No adapter');
	expect(calls).toEqual(['threads']);
});

test('the debugger can only acknowledge the hierarchy file in the requested folder', async () => {
	const session = fakeSession(['(int) $0 = 1', '(const char *) $1 = 0x1 "/tmp/rsh-other/hierarchy.json"'], true);
	await expect(dumpThroughDebugger(session, '/tmp/rsh-5')).rejects.toThrow('inspector');
	expect(session.calls).not.toContain('continue');
});

test('the inspector never substitutes a worker thread for the main thread', async () => {
	const calls: string[] = [];
	const customRequest = async (command: string) => {
		calls.push(command);
		if (command === 'threads') return { threads: [{ id: 2, name: 'Thread 2' }] };
		if (command === 'stackTrace') return { stackFrames: [{ id: 22 }] };
	};
	await expect(dumpThroughDebugger({ customRequest }, '/tmp/rsh-6')).rejects.toThrow('main thread');
	expect(calls).toEqual(['threads']);
});

test('the inspector reads only a regular bounded file and limits both ends of crash logs', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'rsh-test-'));
	const file = join(dir, 'hierarchy.json');
	try {
		const { readOutput } = require('../lib/output');
		writeFileSync(file, 'abcdefgh');
		expect(await readOutput(file, 8)).toBe('abcdefgh');
		await expect(readOutput(file, 4)).rejects.toThrow('too large');
		expect(await readOutput(file, 3, 'head')).toBe('abc');
		expect(await readOutput(file, 3, 'tail')).toBe('fgh');
		unlinkSync(file);
		writeFileSync(join(dir, 'other'), 'abc');
		symlinkSync('other', file);
		await expect(readOutput(file, 8)).rejects.toThrow();
		await expect(readOutput(dir, 8)).rejects.toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('reports only directly contradictory required layout bounds and carries the owner to child layers', () => {
	const rule = { first: 'UIView 0x1', firstAttribute: 7, second: '-', secondAttribute: 0, multiplier: 1, priority: 1000, active: true };
	const node = { controller: 'Screen 0x2', constraints: [
		{ ...rule, relation: 1, constant: 60 },
		{ ...rule, relation: -1, constant: 40 },
		{ ...rule, relation: 0, constant: 50, priority: 750 },
		{ ...rule, relation: 0, constant: 50, active: false },
		{ ...rule, relation: 0, constant: 40, firstAttribute: 8 },
	], children: [{ kind: 'layer' }] };
	const model = readHierarchy({ windows: [node], truncated: true });
	expect(model.nodes[0].conflict).toBe(true);
	expect(model.nodes[0].constraints.map((c: any) => !!c.conflict)).toEqual([true, true, false, false, false]);
	expect(model.nodes[1].controller).toBe('Screen 0x2');
	expect(model.truncated).toBe(true);
	node.constraints[1].constant = 60;
	expect(readHierarchy({ windows: [node] }).nodes[0].conflict).toBe(false);
});

test('malformed property values and addresses cannot call object coercion', () => {
	const invalid = { toString: [] };
	const node = readHierarchy({ windows: [{ address: invalid, properties: [{ name: 'Bad', value: invalid }] }] }).nodes[0];
	expect(node.address).toBeUndefined();
	expect(node.properties).toEqual([]);
});

test('a paused Swift task replacing Thread 1 is checked for main-thread execution before inspecting', async () => {
	const probes: number[] = [];
	const commands: string[] = [];
	const session = { customRequest: async (command: string, args: any) => {
		commands.push(command);
		if (command === 'threads') return { threads: [{ id: 8, name: 'Loader (Task 3)' }, { id: 9, name: 'View.task @ App/App.swift:17 (Task 1)' }] };
		if (command === 'stackTrace') return { stackFrames: [{ id: args.threadId + 100 }] };
		if (args.expression.includes('pthread_main_np')) {
			probes.push(args.frameId);
			return { result: args.frameId === 109 ? '(int) $0 = 1' : '(int) $0 = 0' };
		}
		expect(args.frameId).toBe(109);
		return { result: args.expression.includes('dlsym') ? '(int) $1 = 1' : '(const char *) $2 = 0x10 "/tmp/rsh-task/hierarchy.json"' };
	} };
	expect(await dumpThroughDebugger(session, '/tmp/rsh-task')).toEqual({ file: '/tmp/rsh-task/hierarchy.json' });
	expect(probes).toEqual([108, 109]);
	expect(commands).not.toContain('continue');
	expect(commands).not.toContain('pause');
});

test('a breakpoint with one stale empty stack never sends pause or continue', async () => {
	const fake = fakeSession(['(int) $0 = 1', '(const char *) $1 = "/tmp/rsh-stopped/hierarchy.json"'], true);
	const request = fake.customRequest.bind(fake);
	let stale = true;
	fake.customRequest = async (command: string, args: any) => {
		if (command === 'stackTrace' && stale) {
			stale = false;
			return { stackFrames: [] };
		}
		return request(command, args);
	};
	await dumpThroughDebugger(fake, '/tmp/rsh-stopped', { getStop: () => ({ reason: 'breakpoint' }), wait: async () => {} });
	expect(fake.calls).not.toContain('pause');
	expect(fake.calls).not.toContain('continue');
});

test('the hierarchy panel gets only bounded PNGs copied from regular files', async () => {
	const { copyImages } = require('../lib/output');
	const raw = mkdtempSync(join(tmpdir(), 'rsh-raw-'));
	const clean = mkdtempSync(join(tmpdir(), 'rsh-images-'));
	try {
		const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
		writeFileSync(join(raw, '0.png'), png);
		symlinkSync('0.png', join(raw, '1.png'));
		const large = Buffer.from(png);
		large.writeUInt32BE(50000, 16);
		writeFileSync(join(raw, '2.png'), large);
		writeFileSync(join(raw, '3.png'), 'not a PNG');
		const model = readHierarchy({ windows: [0, 1, 2, 3, 4, 0, 3].map(id => ({ image: id + '.png' })) });
		// A later node refers to a rejected name the process has since replaced.
		function* stream() {
			yield* model.nodes.slice(0, 5);
			writeFileSync(join(raw, '3.png'), png);
			yield* model.nodes.slice(5);
		}
		await copyImages({ nodes: stream() }, raw, clean);
		expect(model.nodes.map((node: any) => node.image)).toEqual(['0.png', undefined, undefined, undefined, undefined, '0.png', undefined]);
		writeFileSync(join(raw, '0.png'), 'replaced');
		expect(readFileSync(join(clean, '0.png'))).toEqual(png);
	} finally {
		rmSync(raw, { recursive: true, force: true });
		rmSync(clean, { recursive: true, force: true });
	}
});
