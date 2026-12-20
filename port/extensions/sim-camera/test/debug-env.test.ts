import { expect, test } from 'bun:test';
const { conflict, withEnvironment } = require('../lib/debug-env');

test('the Main Thread Checker or a scheme DYLD_INSERT_LIBRARIES would replace the library', () => {
	expect(conflict({ mainThreadChecker: true })).toContain('Main Thread Checker');
	expect(conflict({ environment: { DYLD_INSERT_LIBRARIES: '/x.dylib' } })).toContain('DYLD_INSERT_LIBRARIES');
	expect(conflict({ mainThreadChecker: false, environment: { OTHER: '1' } })).toBeUndefined();
	expect(conflict(undefined)).toBeUndefined();
});

test('the variables are set only while the task runs, and the previous values come back', async () => {
	const target: Record<string, string | undefined> = { SIMCTL_CHILD_NSUnbufferedIO: 'NO', KEEP: '1' };
	const seen = await withEnvironment(target, { SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: '/k.dylib', SIMCTL_CHILD_NSUnbufferedIO: 'YES' }, async () => ({ ...target }));
	expect(seen).toEqual({ SIMCTL_CHILD_NSUnbufferedIO: 'YES', KEEP: '1', SIMCTL_CHILD_DYLD_INSERT_LIBRARIES: '/k.dylib' });
	expect(target).toEqual({ SIMCTL_CHILD_NSUnbufferedIO: 'NO', KEEP: '1' });
	await expect(withEnvironment(target, { A: '1' }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
	expect('A' in target).toBe(false);
});

test('two Debug starts do not overlap their environments', async () => {
	const target: Record<string, string> = {};
	const order: string[] = [];
	let release!: () => void;
	const gate = new Promise<void>(resolve => { release = resolve; });
	const first = withEnvironment(target, { V: 'first' }, async () => {
		order.push(`start ${target.V}`);
		await gate;
		order.push(`end ${target.V}`);
	});
	const second = withEnvironment(target, { V: 'second' }, async () => void order.push(`start ${target.V}`));
	await Bun.sleep(5);
	release();
	await Promise.all([first, second]);
	expect(order).toEqual(['start first', 'end first', 'start second']);
	expect('V' in target).toBe(false);
});
