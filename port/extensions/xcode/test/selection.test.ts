import { expect, test } from 'bun:test';
const sel = require('../lib/selection');
const container = { schemes: ['A', 'B'], configurations: ['Debug', 'Release'] };

test('settings win over remembered values', () => {
	const result = sel.pick({ settings: { scheme: 'B', configuration: 'Release', destination: { id: 'iossimulator-U', type: 'iOSSimulator' } }, remembered: { scheme: 'A', destination: { id: 'V', type: 'iOSSimulator' } }, container });
	expect(result).toEqual({ scheme: 'B', configuration: 'Release', destination: { id: 'U', type: 'iOSSimulator' }, missing: [] });
});

test('remembered values fill the gaps', () => {
	const result = sel.pick({ settings: {}, remembered: { scheme: 'A', destination: { id: 'V', type: 'iOSSimulator', name: 'Phone' } }, container });
	expect(result).toEqual({ scheme: 'A', configuration: 'Debug', destination: { id: 'V', type: 'iOSSimulator', name: 'Phone' }, missing: [] });
});

test('a scheme the project no longer has counts as missing', () => {
	const result = sel.pick({ settings: {}, remembered: { scheme: 'Gone' }, container });
	expect(result.scheme).toBeUndefined();
	expect(result.missing).toEqual(['scheme', 'destination']);
});

test('single scheme is taken without asking', () => {
	expect(sel.pick({ settings: {}, remembered: {}, container: { schemes: ['Only'], configurations: [] } }).scheme).toBe('Only');
});

test('configuration falls back to the first when Debug does not exist', () => {
	expect(sel.pick({ settings: {}, remembered: {}, container: { schemes: [], configurations: ['Dev', 'Prod'] } }).configuration).toBe('Dev');
});

test('destination normalisation', () => {
	expect(sel.normalizeDestination({ id: 'iossimulator-U', type: 'iOSSimulator' })).toEqual({ id: 'U', type: 'iOSSimulator' });
	expect(sel.normalizeDestination({ id: '', type: 'iOSSimulator' })).toBeUndefined();
	expect(sel.normalizeDestination('U')).toBeUndefined();
	expect(sel.normalizeDestination({ id: 'U' })).toBeUndefined();
});
