import { expect, test } from 'bun:test';
const s = require('../lib/sweetpad');

test('the delegated commands', () => {
	expect(s.COMMANDS).toEqual({ run: 'sweetpad.build.launch', build: 'sweetpad.build.build', stop: 'sweetpad.build.stop', clean: 'sweetpad.build.clean', test: 'sweetpad.build.test', chooseScheme: 'sweetpad.build.setDefaultScheme', chooseDestination: 'sweetpad.destinations.select' });
});

test('delegation outcome', async () => {
	const base = { id: 'sweetpad.build.launch', has: async () => true };
	expect(await s.plan({ ...base, extension: undefined })).toEqual({ ok: false, reason: 'missing' });
	expect(await s.plan({ ...base, extension: { isActive: true } })).toEqual({ ok: true });
	const activated: string[] = [];
	const result = await s.plan({ ...base, extension: { isActive: false, activate: async () => void activated.push('a') } });
	expect(result).toEqual({ ok: true });
	expect(activated).toEqual(['a']);
	expect(await s.plan({ ...base, has: async () => false, extension: { isActive: true } })).toEqual({ ok: false, reason: 'command' });
	expect(await s.plan({ ...base, extension: { isActive: false, activate: async () => { throw new Error('x'); } } })).toEqual({ ok: false, reason: 'activation' });
});

test('messages name SweetPad and say what to do', () => {
	expect(s.message('missing')).toMatch(/SweetPad.*not installed or disabled/);
	expect(s.message('command')).toMatch(/SweetPad.*does not provide/);
});
