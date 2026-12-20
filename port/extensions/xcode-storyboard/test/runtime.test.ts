import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as edit from '../lib/edit.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch } from './helpers';

const source = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const id = 'Btn-01-xyz';
const specs = [
	{ type: 'number', keyPath: 'layer.cornerRadius', value: 8.5 },
	{ type: 'number', keyPath: 'tag', value: 0 },
	{ type: 'boolean', keyPath: 'hidden', value: false },
	{ type: 'string', keyPath: 'accessibilityLabel', value: 'A & B' },
	{ type: 'point', keyPath: 'center', value: { x: -2, y: 4 } },
	{ type: 'size', keyPath: 'contentSize', value: { width: 12, height: 23 } },
	{ type: 'rect', keyPath: 'bounds', value: { x: 0, y: -3, width: 12, height: 23 } },
	{ type: 'image', keyPath: 'badge', value: 'Logo' },
	{ type: 'color', keyPath: 'tintColor', value: { kind: 'system', name: 'systemIndigoColor' } },
	{ type: 'nil', keyPath: 'accessibilityHint' },
];

function edited() {
	return specs.reduce((text, spec) => applyEdits(text, edit.addRuntime(openDocument(text), id, spec)), source);
}

function check(text: string) {
	const values = inspect(openDocument(text), id)!.runtime;
	expect(values).toHaveLength(specs.length);
	for (const [index, spec] of specs.entries()) expect(values[index]).toMatchObject({ index, ...spec });
}

test('a runtime edit round trips every supported type and preserves unknown siblings', () => {
	const text = edited().replace('<userDefinedRuntimeAttribute type="number"', '<metadata/><userDefinedRuntimeAttribute type="number"');
	check(text);
	const updated = applyEdits(text, edit.setRuntime(openDocument(text), id, 0, { ...specs[0], value: 42 }));
	expect(updated).toContain('<metadata/>');
	expect(inspect(openDocument(updated), id)!.runtime[0].value).toBe(42);
	expect(inspect(openDocument(applyEdits(updated, edit.removeRuntime(openDocument(updated), id, 0))), id)!.runtime[0].keyPath).toBe('tag');
});

test('a duplicate key path, a missing component and an invalid color never create an ambiguous attribute', () => {
	const doc = openDocument(edited());
	expect(() => edit.addRuntime(doc, id, specs[0])).toThrow(/already/);
	expect(() => edit.setRuntime(doc, id, 1, specs[0])).toThrow(/already/);
	expect(() => edit.addRuntime(doc, id, { type: 'rect', keyPath: 'frame', value: { width: 1, y: 2 } })).toThrow(/number/);
	expect(() => edit.addRuntime(doc, id, { type: 'color', keyPath: 'fill', value: { kind: 'default' } })).toThrow(/color/);
});

test.skipIf(!hasIbtool)('Interface Builder preserves nonzero numeric values and typed runtime properties on rewrite', () => {
	const work = scratch();
	try {
		const file = work.write('Original.storyboard', edited());
		const rewritten = join(work.dir, 'Rewritten.storyboard');
		execFileSync('/usr/bin/xcrun', ['ibtool', '--upgrade', '--write', rewritten, file], { timeout: 12000 });
		check(readFileSync(rewritten, 'utf8'));
		execFileSync('/usr/bin/xcrun', ['ibtool', '--compile', join(work.dir, 'Compiled.storyboardc'), rewritten], { timeout: 12000 });
	} finally {
		work.remove();
	}
}, 30000);

test('a runtime color edit preserves Display P3, numeric precision and unrelated metadata', () => {
	const text = '<document targetRuntime="iOS.CocoaTouch"><objects><view id="example"><userDefinedRuntimeAttributes><userDefinedRuntimeAttribute type="color" keyPath="fill" marker="outer"><color key="value" red="0.300" green="0" blue="0.2345678912345" alpha="1" colorSpace="custom" customColorSpace="displayP3" marker="inner"/></userDefinedRuntimeAttribute></userDefinedRuntimeAttributes></view></objects></document>';
	const spec = { type: 'color', keyPath: 'fillColor', value: { kind: 'rgb', r: 0.3, g: 0, b: 0.2345678912345, a: 0.5 } };
	const updated = applyEdits(text, edit.setRuntime(openDocument(text), 'example', 0, spec));
	expect(updated).toBe(text.replace('keyPath="fill"', 'keyPath="fillColor"').replace('alpha="1"', 'alpha="0.5"'));
});

test('navigation and bar item custom classes expose and retain runtime attributes', () => {
	for (const name of ['navigationItem', 'barButtonItem', 'tabBarItem']) {
		const file = `<document targetRuntime="iOS.CocoaTouch"><objects><${name} id="item" title="Account" customClass="AccountItem"/></objects></document>`;
		const doc = openDocument(file);
		expect(inspect(doc, 'item')!.canHaveRuntime).toBe(true);
		const spec = { type: 'string', keyPath: 'nickname', value: 'First' };
		const added = applyEdits(file, edit.addRuntime(doc, 'item', spec));
		const next = applyEdits(added, edit.setRuntime(openDocument(added), 'item', 0, { ...spec, value: 'Second' }));
		expect(inspect(openDocument(next), 'item')!.runtime).toEqual([{ ...spec, index: 0, value: 'Second' }]);
		expect(next).toContain('title="Account" customClass="AccountItem"');
	}
	const guide = '<document targetRuntime="iOS.CocoaTouch"><objects><viewLayoutGuide key="safeArea" id="safe"/></objects></document>';
	expect(() => edit.addRuntime(openDocument(guide), 'safe', specs[1])).toThrow(/runtime/i);
});
