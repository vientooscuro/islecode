import { expect, test } from 'bun:test';
import { validate } from '../messages.js';

test('known messages are rebuilt from their fields alone', () => {
	expect(validate({ type: 'ready', extra: 1 })).toEqual({ type: 'ready' });
	expect(validate({ type: 'select', id: 'Ttl-lb-001', __proto__: { x: 1 } })).toEqual({ type: 'select', id: 'Ttl-lb-001' });
	expect(validate({ type: 'select' })).toEqual({ type: 'select' });
	expect(validate({ type: 'setField', id: 'abc-de-fgh', field: 'text', value: 'x', evil: true })).toEqual({ type: 'setField', id: 'abc-de-fgh', field: 'text', value: 'x' });
	expect(validate({ type: 'setField', id: 'abc-de-fgh', field: 'textColor', value: { kind: 'rgb', r: 1, g: 0, b: 0, a: 1 } })!.value).toEqual({ kind: 'rgb', r: 1, g: 0, b: 0, a: 1 });
	expect(validate({ type: 'setFrame', id: 'a-b-c', x: 1, width: 5 })).toEqual({ type: 'setFrame', id: 'a-b-c', x: 1, width: 5 });
	expect(validate({ type: 'addRuntime', id: 'a-b-c', spec: { type: 'number', keyPath: 'layer.cornerRadius', value: 4, extra: 1 } })).toEqual({ type: 'addRuntime', id: 'a-b-c', spec: { type: 'number', keyPath: 'layer.cornerRadius', value: 4 } });
});

test('anything else is refused', () => {
	for (const bad of [undefined, null, 'x', [], {}, { type: 5 }, { type: 'nope' }, { type: 'toString' }, { type: '__proto__' },
		{ type: 'select', id: '../x' }, { type: 'select', id: 'a'.repeat(41) }, { type: 'reveal' }, { type: 'setField', id: 'a-b-c', field: 'a b', value: 1 }, { type: 'setField', id: 'a-b-c', field: 'text' },
		{ type: 'setField', id: 'a-b-c', field: 'text', value: { nested: { deep: 1 } } }, { type: 'setField', id: 'a-b-c', field: 'text', value: [1] }, { type: 'setField', id: 'a-b-c', field: 'text', value: 'x'.repeat(100001) },
		{ type: 'setField', id: 'a-b-c', field: 'text', value: NaN }, { type: 'setFrame', id: 'a-b-c', x: 'one' }, { type: 'setFrame', id: 'a-b-c', x: Infinity },
		{ type: 'setConstraint', id: 'a-b-c', field: 'text', value: 1 }, { type: 'removeRuntime', id: 'a-b-c', index: -1 }, { type: 'removeRuntime', id: 'a-b-c', index: 1.5 },
		{ type: 'addRuntime', id: 'a-b-c', spec: { type: 5, keyPath: 'a' } }, { type: 'addRuntime', id: 'a-b-c', spec: 'x' }]) {
		expect(validate(bad), JSON.stringify(bad)).toBeUndefined();
	}
});

test('an object value has at most eight scalar fields', () => {
	expect(validate({ type: 'setField', id: 'a-b-c', field: 'f', value: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 1])) })).toBeUndefined();
	expect(validate({ type: 'setField', id: 'a-b-c', field: 'f', value: { 'bad key': 1 } })).toBeUndefined();
});
