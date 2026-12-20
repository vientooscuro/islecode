// A model with thousands of attributes: reading, one edit and the patch the page gets stay fast, and nothing the file
// holds makes the parser loop or throw anything but an Error.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from '../lib/session.js';
import { open, plain } from '../lib/model.js';
import * as ops from '../lib/ops.js';
import { applyEdits } from '../lib/xml.js';

const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<model type="com.apple.IDECoreDataModeler.DataModel" documentVersion="1.0" lastSavedToolsVersion="25533" systemVersion="25A354" minimumToolsVersion="Automatic" sourceLanguage="Swift" userDefinedModelVersionIdentifier="">\n';
function wide(attributes: number, entities: number): string {
	const rows = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `        <attribute name="${prefix}${i}" optional="YES" attributeType="String" defaultValueString="v${i}"/>`).join('\n');
	const many = `    <entity name="Wide" representedClassName="Wide" syncable="YES" codeGenerationType="class">\n${rows(attributes, 'a')}\n    </entity>`;
	const others = Array.from({ length: entities }, (_, i) => `    <entity name="E${i}" representedClassName="E${i}" syncable="YES" codeGenerationType="class">\n${rows(10, 'p')}\n    </entity>`).join('\n');
	return `${head}${many}\n${others}\n    <elements/>\n</model>`;
}

const time = <T>(run: () => T): [T, number] => {
	const start = performance.now();
	const value = run();
	return [value, performance.now() - start];
};

test('5000 attributes in one entity and 300 more entities stay smooth', async () => {
	const text = wide(5000, 300);
	const [parsed, openMs] = time(() => open(text));
	const [model, plainMs] = time(() => plain(parsed));
	const [edits, editMs] = time(() => ops.setField(open(text), { kind: 'attribute', entity: 'Wide', name: 'a4321', key: 'optional', value: false }));
	const next = applyEdits(text, edits);
	expect(next.length).toBeLessThan(text.length);
	expect(model.entities.length).toBe(301);
	const posted: any[] = [];
	let current = text;
	let version = 1;
	const session = createSession({ getText: () => current, getVersion: () => version, post: (m: unknown) => void posted.push(m), applyEdits: async () => true, showError: () => {}, openText: () => {}, ask: async () => undefined, showUsages: async () => {}, run: async () => {} });
	const [, readyMs] = await (async () => {
		const start = performance.now();
		await session.onMessage({ type: 'ready' });
		return [undefined, performance.now() - start];
	})();
	posted.length = 0;
	current = next;
	version++;
	const [, patchMs] = time(() => session.documentChanged());
	expect(posted[0].entities.map((entity: any) => entity.name)).toEqual(['Wide']);
	console.log(`scale: open ${openMs.toFixed(0)} ms, plain ${plainMs.toFixed(0)} ms, edit ${editMs.toFixed(0)} ms (incl. open), ready ${readyMs.toFixed(0)} ms, patch ${patchMs.toFixed(0)} ms for ${(text.length / 1e6).toFixed(1)} MB`);
	expect(openMs + plainMs).toBeLessThan(1500);
	expect(editMs).toBeLessThan(1000);
	expect(patchMs).toBeLessThan(1500);
}, 60000);

test('mutations of a real model end in a result or an Error, never a hang', () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/all.xcdatamodeld/All.xcdatamodel/contents'), 'utf8');
	let seed = 11;
	const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
	const chars = '<>"\'&/=! ?-[]\n\0x';
	let opened = 0;
	for (let i = 0; i < 4000; i++) {
		const at = Math.floor(rand() * text.length);
		const mutated = i % 3 === 0 ? text.slice(0, at) : text.slice(0, at) + chars[Math.floor(rand() * chars.length)] + text.slice(at + 1 + Math.floor(rand() * 3));
		try {
			const model = plain(open(mutated));
			opened++;
			expect(Array.isArray(model.entities)).toBe(true);
		} catch (error) {
			expect(error).toBeInstanceOf(Error);
		}
	}
	expect(opened).toBeGreaterThan(0);
});

test('a hostile nesting or size is refused', () => {
	expect(() => open(`${head}${'<entity name="A">'.repeat(100)}`)).toThrow();
	expect(() => open('<model type="com.apple.IDECoreDataModeler.DataModel"><entity name="A"/><entity name="A"/></model>')).toThrow(/twice/);
	expect(() => open('<model type="other"/>')).toThrow(/not a Core Data/);
	expect(() => open(`<!DOCTYPE model [<!ENTITY a "b">]><model type="com.apple.IDECoreDataModeler.DataModel"/>`)).toThrow();
});
