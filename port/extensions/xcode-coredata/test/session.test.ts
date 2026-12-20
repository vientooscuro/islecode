import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSession } from '../lib/session.js';
import { applyEdits } from '../lib/xml.js';

const fixtures = join(import.meta.dir, 'fixtures');
const simple = readFileSync(join(fixtures, 'simple.xcdatamodeld/Simple.xcdatamodel/contents'), 'utf8');

function setup(initial = simple, answer: string | null = 'Set Renaming ID') {
	const state = { text: initial, version: 1, posted: [] as any[], errors: [] as string[], opened: 0, asked: [] as string[], usages: [] as any[], commands: [] as any[], edits: 0 };
	const host = {
		getText: () => state.text,
		getVersion: () => state.version,
		post: (message: unknown) => state.posted.push(message),
		applyEdits: async (edits: any[], version: number) => {
			if (version !== state.version) return false;
			state.text = applyEdits(state.text, edits);
			state.version++;
			state.edits++;
			session.documentChanged();
			return true;
		},
		showError: (message: string) => state.errors.push(message),
		openText: () => void state.opened++,
		ask: async (prompt: string) => {
			state.asked.push(prompt);
			return answer ?? undefined;
		},
		showUsages: async (usage: any) => void state.usages.push(usage),
		run: async (command: string, version?: string) => void state.commands.push([command, version]),
		info: () => ({ names: ['Simple.xcdatamodel'], current: 'Simple.xcdatamodel', active: 'Simple.xcdatamodel' }),
	};
	const session = createSession(host);
	return { state, session };
}

test('ready sends the schema, the model-level data and the entities in chunks', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	const init = state.posted[0];
	expect(init.type).toBe('init');
	expect(init.order).toEqual(['Author', 'Book']);
	expect(init.meta.elements.Book).toEqual({ x: 135, y: -18, width: 128, height: 88 });
	expect(init.schema.kinds.attribute.some((field: any) => field.key === 'attributeType')).toBe(true);
	expect(state.posted.filter(m => m.type === 'entities').flatMap(m => m.entities).map((entity: any) => entity.name)).toEqual(['Author', 'Book']);
});

test('an edit becomes a patch with only the changed entity', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'set', kind: 'attribute', entity: 'Book', name: 'title', key: 'optional', value: true });
	expect(state.posted.length).toBe(1);
	const patch = state.posted[0];
	expect(patch.type).toBe('patch');
	expect(patch.entities.map((entity: any) => entity.name)).toEqual(['Book']);
	expect(patch.entities[0].attributes[0].attrs.optional).toBe('YES');
	expect(patch.order).toBeUndefined();
});

test('adding and removing an entity sends the order and the removal', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'add', kind: 'entity', name: 'Shelf', x: 1, y: 2 });
	expect(state.posted[0].order).toEqual(['Author', 'Book', 'Shelf']);
	expect(state.posted[0].meta.elements.Shelf.x).toBe(1);
	state.posted.length = 0;
	await session.onMessage({ type: 'remove', kind: 'entity', name: 'Shelf' });
	expect(state.posted[0].remove).toEqual(['Shelf']);
});

test('a change from outside is followed', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	state.text = simple.replace('name="title"', 'name="heading"');
	state.version++;
	session.documentChanged();
	expect(state.posted[0].type).toBe('patch');
	expect(state.posted[0].entities.map((entity: any) => entity.name)).toEqual(['Book']);
});

test('a broken file shows the message and is left alone', async () => {
	const { state, session } = setup('<model');
	await session.onMessage({ type: 'ready' });
	expect(state.posted[0].type).toBe('error');
	await session.onMessage({ type: 'add', kind: 'entity', name: 'X' });
	expect(state.errors[0]).toContain('left as it is');
	expect(state.text).toBe('<model');
});

test('a bad edit shows the reason and sends the truth back', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	state.posted.length = 0;
	await session.onMessage({ type: 'set', kind: 'attribute', entity: 'Author', name: 'born', key: 'defaultValueString', value: 'abc' });
	expect(state.errors[0]).toContain('not a valid');
	expect(state.text).toBe(simple);
	expect(state.posted.at(-1).type).toBe('patch');
});

test('a message of the wrong shape is ignored', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'set', kind: 'attribute', entity: '../x', name: 'a', key: 'optional', value: true });
	await session.onMessage({ type: 'launch' });
	await session.onMessage(undefined);
	expect(state.errors.length).toBe(3);
	expect(state.edits).toBe(0);
});

test('a rename asks for the renaming id, applies in one step and lists the usages', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'rename', kind: 'entity', name: 'Author', to: 'Writer' });
	expect(state.asked.length).toBe(1);
	expect(state.edits).toBe(1);
	expect(state.text).toContain('elementID="Author"');
	expect(state.usages[0]).toMatchObject({ entity: 'Author', className: 'Author', kind: 'entity', to: 'Writer' });
	const skipped = setup(simple, null);
	await skipped.session.onMessage({ type: 'ready' });
	await skipped.session.onMessage({ type: 'rename', kind: 'attribute', entity: 'Book', name: 'title', to: 'heading' });
	expect(skipped.state.text).toBe(simple);
});

test('commands go to the host', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	await session.onMessage({ type: 'command', command: 'switchVersion', version: 'Simple 2.xcdatamodel' });
	expect(state.commands).toEqual([['switchVersion', 'Simple 2.xcdatamodel']]);
});

test('the page may ask for the diagnostics to be shown', async () => {
	const { state, session } = setup();
	await session.onMessage({ type: 'ready' });
	session.showDiagnostics([{ entity: 'Book', property: 'title', severity: 'error', text: 'x' }]);
	expect(state.posted.at(-1)).toEqual({ type: 'diagnostics', items: [{ entity: 'Book', property: 'title', severity: 'error', text: 'x' }] });
});
