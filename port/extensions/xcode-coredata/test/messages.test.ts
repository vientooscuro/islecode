import { expect, test } from 'bun:test';
import { validate } from '../lib/messages.js';

test('known messages are rebuilt from their fields alone', () => {
	expect(validate({ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'optional', value: true, extra: '<script>' })).toEqual({ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'optional', value: true });
	expect(validate({ type: 'add', kind: 'attribute', entity: 'A', name: 'b', attrType: 'Integer 32' })).toEqual({ type: 'add', kind: 'attribute', entity: 'A', name: 'b', attrType: 'Integer 32' });
	expect(validate({ type: 'move', items: [{ name: 'A', x: 1, y: 2 }] })).toEqual({ type: 'move', items: [{ name: 'A', x: 1, y: 2 }] });
	expect(validate({ type: 'command', command: 'validate' })).toEqual({ type: 'command', command: 'validate' });
});

test('anything else is refused', () => {
	const bad: unknown[] = [
		undefined, null, 'x', [], {}, { type: 'nope' }, { type: 'constructor' }, { type: '__proto__' },
		{ type: 'set', kind: 'attribute', entity: 'A b', name: 'b', key: 'optional', value: true },
		{ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'toString', value: true },
		{ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'optional', value: { a: 1 } },
		{ type: 'set', kind: 'attribute', entity: 'A', key: 'optional', value: true },
		{ type: 'add', kind: 'attribute', entity: 'A', name: 'b', attrType: 'Float64' },
		{ type: 'add', kind: 'entity', name: '1bad' },
		{ type: 'move', items: [{ name: 'A', x: Infinity, y: 0 }] },
		{ type: 'move', items: 'A' },
		{ type: 'command', command: 'rm -rf' },
		{ type: 'setUserInfo', target: { kind: 'entity', name: 'A' }, entries: [['k']] },
		{ type: 'setConstraints', entity: 'A', groups: [['a', 'b c']] },
		{ type: 'setIndexes', entity: 'A', indexes: [{ name: 'i', elements: [{ property: 'a', type: 'Binary', order: 'sideways' }] }] },
		{ type: 'rename', kind: 'entity', name: 'A', to: 'x'.repeat(5000) },
	];
	for (const message of bad) expect(validate(message)).toBeUndefined();
});

test('text is bounded and holds no NUL', () => {
	expect(validate({ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'defaultValueString', value: 'x\0' })).toBeUndefined();
	expect(validate({ type: 'set', kind: 'attribute', entity: 'A', name: 'b', key: 'defaultValueString', value: 'x'.repeat(5000) })).toBeUndefined();
});
