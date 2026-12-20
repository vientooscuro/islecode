import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits } from '../json.js';
import { createAssetsSession } from '../assets-session.js';

const image = readFileSync(join(import.meta.dir, 'fixtures/image.imageset.json'), 'utf8');

function setup(kind = 'imageset', initial = image, files = ['logo.png', 'logo@2x.png']) {
	const state = { text: initial, version: 1, posted: [] as any[], errors: [] as string[], files: [...files], written: [] as [string, number][], picked: undefined as any };
	const host = {
		kind,
		getText: () => state.text,
		getVersion: () => state.version,
		post: (m: unknown) => state.posted.push(m),
		applyEdits: async (edits: any[], version: number) => {
			if (version !== state.version) return false;
			state.text = applyEdits(state.text, edits);
			state.version++;
			session.documentChanged();
			return true;
		},
		showError: (m: string) => state.errors.push(m),
		openText: () => {},
		listFiles: async () => state.files,
		writeFile: async (name: string, bytes: Uint8Array) => {
			state.files.push(name);
			state.written.push([name, bytes.byteLength]);
		},
		pickFile: async () => state.picked,
		fileUri: (name: string) => `webview:/${name}`,
	};
	const session = createAssetsSession(host);
	return { state, session };
}

test('ready sends the model with thumbnails for files that exist', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	const model = state.posted[0];
	expect(model.type).toBe('model');
	expect(model.view.images[0]).toMatchObject({ filename: 'logo.png', src: 'webview:/logo.png' });
	expect(model.view.images[2].src).toBeUndefined();
});

test('a dropped file is written under a free name and referenced, never overwriting', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'dropFile', index: 2, name: 'logo.png', data: new Uint8Array(10) });
	expect(state.written).toEqual([['logo 2.png', 10]]);
	expect(state.files).toEqual(['logo.png', 'logo@2x.png', 'logo 2.png']);
	expect(state.text).toContain('"filename" : "logo 2.png"');
	expect(state.text.match(/"filename" : "logo.png"/g)!.length).toBe(1);
	expect(state.posted.at(-1).view.images[2].filename).toBe('logo 2.png');
});

test('a picked file is handled like a dropped one, and cancelling does nothing', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'pickFile', index: 2 });
	expect(state.text).toBe(image);
	state.picked = { name: 'new.png', bytes: new Uint8Array(3) };
	await session.onMessage({ type: 'pickFile', index: 2 });
	expect(state.written).toEqual([['new.png', 3]]);
	expect(state.text).toContain('"filename" : "new.png"');
});

test('an index outside the set or an unsafe name writes nothing', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'dropFile', index: 99, name: 'a.png', data: new Uint8Array(1) });
	await session.onMessage({ type: 'dropFile', index: 0, name: '../a.png', data: new Uint8Array(1) });
	state.picked = { name: '../../x.png', bytes: new Uint8Array(1) };
	await session.onMessage({ type: 'pickFile', index: 0 });
	expect(state.written).toEqual([]);
	expect(state.text).toBe(image);
	expect(state.errors.length).toBe(3);
});

test('an invalid file is an error and stays untouched', async () => {
	const { state, session } = setup('imageset', '{ "images": [ , ] }');
	await session.onMessage({ type: 'ready' });
	expect(state.posted[0]).toMatchObject({ type: 'error' });
	await session.onMessage({ type: 'removeSlot', index: 0 });
	expect(state.text).toBe('{ "images": [ , ] }');
});

test('a message for another kind is refused', async () => {
	const { state, session } = setup('imageset');
	await session.onMessage({ type: 'addColor', ap: [] });
	expect(state.text).toBe(image);
	expect(state.errors.length).toBe(1);
});

test('edits arrive as a new model', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'setProp', name: 'template-rendering-intent', value: 'original' });
	expect(state.posted.at(-1).view.template).toBe('original');
	await session.onMessage({ type: 'removeSlot', index: 0 });
	expect(state.posted.at(-1).view.images.length).toBe(4);
});
