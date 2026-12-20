import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { createSession } = require('../lib/settings-session');
const { load } = require('../lib/pbxproj');
const { createEditor } = require('../lib/pbxedit');
const { parse, toJs } = require('../lib/xmlplist');
const { validate } = require('../lib/settings-messages');
const project = '/w/GroupsApp.xcodeproj';
const pbx = `${project}/project.pbxproj`;
const plist = '/w/App/Info.plist';
const fixture = readFileSync(`${import.meta.dir}/fixtures/pbx/groups.pbxproj`, 'utf8');
const withInfo = (file = 'App/Info.plist') => fixture.replaceAll('GENERATE_INFOPLIST_FILE = YES;', `GENERATE_INFOPLIST_FILE = NO; INFOPLIST_FILE = ${file};`);

const sample = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <!-- keep this comment, the CRLFs and the unusual indentation -->
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>example</string>
        <string>test</string>
      </array>
      <key>Enabled</key><true />
    </dict>
  </array>
  <key>Size</key><integer>9223372036854775807</integer>
  <key>Scale</key><real>1.20</real>
  <key>Date</key><date>2025-01-01T00:00:00Z</date>
  <key>Data</key><data>AAEC</data>
  <key>Options</key><dict />
</dict>
</plist>
`.replaceAll('\n', '\r\n');

function harness(source = sample, text = withInfo()) {
	const disk = new Map([[pbx, text], [plist, source]]);
	const states: any[] = [];
	const warnings: string[] = [];
	const writes: string[] = [];
	const reads: string[] = [];
	const checkPath = async (file: string) => file.startsWith('/w/');
	const model = () => load(disk.get(pbx), project);
	const editor = createEditor({
		cliPath: () => undefined,
		readFile: async (file: string) => disk.get(file),
		writeFile: async (file: string, content: string) => { disk.set(file, content); writes.push(file); },
		isDirty: () => false,
		checkPath,
	});
	let beforeEdit: (() => void) | undefined;
	const session = createSession({
		targetName: 'GroupsApp',
		deps: {
			project: model,
			xcconfigs: async () => ({}),
			readText: async (file: string) => { reads.push(file); return disk.get(file); },
			edit: async (work: any) => {
				beforeEdit?.();
				return editor.apply(model(), work, { needsCli: false });
			},
			checkPath,
			post: (message: any) => states.push(message),
			warn: (message: string) => warnings.push(message),
		},
	});
	const info = () => states.at(-1).info;
	const send = (message: any) => session.onMessage({ revision: info().revision, ...message });
	const set = (path: (string | number)[], kind: string, value: string, add = false) => send({ type: 'setInfoValue', path, kind, value, add });
	const remove = (path: (string | number)[]) => send({ type: 'removeInfoValue', path });
	return { session, info, send, set, remove, editor, disk, reads, writes, warnings, beforeEdit: (fn: () => void) => { beforeEdit = fn; } };
}

const list = ['CFBundleURLTypes', 0, 'CFBundleURLSchemes'];

test('Info exposes typed nested rows and edits one scalar without reserializing the file, with Undo', async () => {
	const source = sample.replace('<key>Date</key>', '<key>Other</key><special>unchanged</special><key>Date</key>');
	const h = harness(source);
	await h.session.load();
	expect(h.info()).toMatchObject({ mode: 'file', file: 'App/Info.plist' });
	expect(h.info().revision).toBeNumber();
	const row = (key: string) => h.info().rows.find((item: any) => item.key === key);
	const nested = row('CFBundleURLTypes').children[0];
	expect(nested).toMatchObject({ key: 0, kind: 'dict', editable: true });
	expect(nested.children[0].children[1]).toMatchObject({ key: 1, kind: 'string', value: 'test', editable: true });
	expect(nested.children[1]).toMatchObject({ key: 'Enabled', kind: 'bool', value: 'true' });
	expect(row('Size')).toMatchObject({ kind: 'integer', value: '9223372036854775807' });
	expect(row('Scale')).toMatchObject({ kind: 'real', value: '1.20' });
	for (const [key, kind] of [['Data', 'data'], ['Date', 'date'], ['Other', 'unknown']]) {
		expect(row(key)).toMatchObject({ kind, editable: false });
	}
	await h.set([...list, 1], 'string', 'A & B <tag> 📲');
	expect(h.warnings).toEqual([]);
	expect(h.writes).toEqual([plist]);
	expect(h.disk.get(plist)).toBe(source.replace('<string>test</string>', '<string>A &amp; B &lt;tag&gt; 📲</string>'));
	await h.set([...list, 1], 'string', 'A & B <tag> 📲');
	expect(h.writes).toEqual([plist]);
	expect(await h.editor.undo()).toBe(true);
	expect(h.disk.get(plist)).toBe(source);
});

test('Info inserts nested containers, preserves types, inserts at an array index and removes just that item', async () => {
	const h = harness();
	await h.session.load();
	await h.set([...list, 1], 'string', 'inserted', true);
	expect(h.disk.get(plist)).toBe(sample.replace('        <string>test', '        <string>inserted</string>\r\n        <string>test'));
	await h.remove([...list, 1]);
	expect(h.disk.get(plist)).toBe(sample);
	await h.set(['Options', 'a.b'], 'array', '', true);
	await h.set(['Options', 'a.b', 0], 'dict', '', true);
	await h.set(['Options', 'a.b', 0, 'Flag~ipad'], 'bool', 'true', true);
	await h.set(['Options', 'a.b', 0, 'Count'], 'integer', '-5', true);
	await h.set(['Options', 'a.b', 1], 'real', '2.55e-2', true);
	await h.set(['CFBundleURLTypes', 0, 'Enabled'], 'bool', 'false');
	await h.set(['Size'], 'integer', '-9223372036854775808');
	await h.set(['Scale'], 'real', '0.5');
	await h.remove(['Options', 'a.b', 0, 'Flag~ipad']);
	const out = h.disk.get(plist)!;
	expect(h.warnings).toEqual([]);
	expect(out).toContain('<integer>-9223372036854775808</integer>');
	expect(out).not.toContain('Flag~ipad');
	expect(out).toContain('<real>2.55e-2</real>');
	expect(toJs(parse(out).root)).toMatchObject({ Options: { 'a.b': [{ Count: -5 }, '2.55e-2'] }, CFBundleURLTypes: [{ Enabled: false, CFBundleURLSchemes: ['example', 'test'] }], Scale: '0.5' });
	if (process.platform === 'darwin') {
		const lint = Bun.spawnSync(['/usr/bin/plutil', '-lint', '-'], { stdin: Buffer.from(out) });
		expect(lint.exitCode).toBe(0);
	}
	await h.remove(['Options', 'a.b']);
	expect(toJs(parse(h.disk.get(plist)).root).Options).toEqual({});
});

test('Info refuses stale revisions and file changes, including an edit between reading the file and writing it', async () => {
	const h = harness();
	await h.session.load();
	const old = h.info().revision;
	await h.remove([...list, 0]);
	const changed = h.disk.get(plist);
	await h.send({ type: 'removeInfoValue', path: [...list, 0], revision: old });
	expect(h.disk.get(plist)).toBe(changed);
	const external = sample.replace('example', 'external');
	h.disk.set(plist, external);
	await h.remove([...list, 0]);
	expect(h.disk.get(plist)).toBe(external);
	h.beforeEdit(() => h.disk.set(plist, sample));
	await h.set(['Scale'], 'real', '3');
	expect(h.writes).toEqual([plist]);
	expect(h.disk.get(plist)).toBe(sample);
	expect(h.warnings).toHaveLength(3);
});

test('a capability touching Info preserves all unrelated entries and their original spelling', async () => {
	const h = harness();
	await h.session.load();
	const modes = (enabled: boolean) => h.send({ type: 'setCapability', id: 'backgroundModes', enabled, values: ['fetch'] });
	await modes(true);
	expect(h.warnings).toEqual([]);
	expect(h.disk.get(plist)).toContain('<string>fetch</string>');
	await modes(false);
	expect(h.disk.get(plist)).toBe(sample);
});

test('Info handles complete and compact XML, numeric entities and opaque siblings', async () => {
	const source = '<plist><dict><key>Title&#x2e;en</key><string>rock &#38; roll</string><key>Extension</key><custom key="keep">z</custom></dict></plist>';
	const h = harness(source);
	await h.session.load();
	expect(h.info().rows[0]).toMatchObject({ key: 'Title.en', value: 'rock & roll' });
	await h.set(['Title.en'], 'string', 'replaced');
	expect(h.disk.get(plist)).toBe(source.replace('rock &#38; roll', 'replaced'));
	await h.set(['A & B'], 'string', 'example', true);
	expect(h.disk.get(plist)).toContain('<key>A &amp; B</key><string>example</string>');
	await h.remove(['A & B']);
	expect(h.disk.get(plist)).toBe(source.replace('rock &#38; roll', 'replaced'));
});

test('a changed target cannot redirect an Info message to another file', async () => {
	const h = harness();
	await h.session.load();
	h.disk.set(pbx, withInfo('App/Other.plist'));
	h.disk.set('/w/App/Other.plist', sample);
	await h.remove(['Scale']);
	expect(h.writes).toEqual([]);
	expect(h.warnings).toHaveLength(1);
	expect(h.info().file).toBe('App/Other.plist');
});

test('Info accepts an empty dictionary, escaped names and comments between a key and its value', async () => {
	const h = harness('<plist>\n<dict/>\n</plist>');
	await h.session.load();
	await h.set(['R&D'], 'array', '', true);
	await h.set(['R&D', 0], 'string', '<script> & text', true);
	expect(h.disk.get(plist)).toBe('<plist>\n<dict>\n\t<key>R&amp;D</key>\n\t<array>\n\t\t<string>&lt;script&gt; &amp; text</string>\n\t</array>\n</dict>\n</plist>');
	const other = harness('<plist><dict><key>Key</key><!-- keep --><false/><key>Next</key><string>value</string></dict></plist>');
	await other.session.load();
	await other.remove(['Key']);
	expect(other.disk.get(plist)).toBe('<plist><dict><!-- keep --><key>Next</key><string>value</string></dict></plist>');
});

test('Info rejects invalid path segments, unknown types and prototype keys before dispatch', () => {
	const message = { type: 'setInfoValue', revision: 1, path: ['Options', 'String'], add: true, kind: 'string', value: 'abc' };
	expect(validate({ ...message, file: '/w/other' })).toEqual(message);
	for (const path of [[], [null], ['a', -1], ['a', 1.5], ['a', 2 ** 53], ['a', {}], ['a', ''], ['a'.repeat(201)], ['..'], ['__proto__'], ['constructor'], ['prototype'], ['a\0b'], ['a\nb'], Array(2), Array(65).fill(0)]) {
		expect(validate({ ...message, path })).toBeUndefined();
		expect(validate({ type: 'removeInfoValue', revision: 1, path })).toBeUndefined();
	}
	for (const patch of [{ revision: undefined }, { revision: -1 }, { revision: 1.2 }, { kind: 'raw' }, { kind: 'data' }, { add: 'false' }, { value: {} }]) {
		expect(validate({ ...message, ...patch })).toBeUndefined();
	}
});

test('Info rejects invalid scalar values, container replacement, duplicate additions and stale indices', async () => {
	const h = harness();
	await h.session.load();
	const attempts: any[] = [
		[['Size'], 'integer', '1.3'], [['Size'], 'integer', '9223372036854775808'], [['Scale'], 'real', 'Infinity'], [['Scale'], 'real', '1e400'],
		[['Size'], 'string', 'zero\0byte'], [['Size'], 'string', '\uD800'], [['Size'], 'bool', '1'], [['Options'], 'string', 'wipe'],
		[['Size'], 'integer', '22', true], [['Missing'], 'string', 'x'], [['Options', 'new'], 'dict', 'not empty', true],
		[['Date'], 'string', 'date'], [[...list, '1'], 'string', 'x'], [[...list, 2], 'string', 'x'], [[...list, 5], 'string', 'x', true],
		[['Options', 0], 'string', 'x', true], [['Size', 'nested'], 'string', 'x', true],
	];
	for (const [path, kind, value, add] of attempts) await h.set(path, kind, value, add);
	await h.remove([...list, 2]);
	await h.remove(['Data']);
	await h.send({ type: 'setInfoKey', key: 'Options', value: 'wipe' });
	await h.send({ type: 'removeInfoKey', key: 'Options' });
	expect(h.writes).toEqual([]);
	expect(h.warnings).toHaveLength(attempts.length + 4);
});

test('Info refuses ambiguous, malformed, binary or inaccessible files and never accepts a file path from the page', async () => {
	for (const sample of ['<plist><dict><key>a</key><true/><key>a</key><false/></dict></plist>', '<plist><array/></plist>', '<plist><dict></plist>', 'bplist00',
		'<plist><dict><key>Name</key><string>&#0;</string></dict></plist>', '<plist><dict><key>Title</key><string>x\0y</string></dict></plist>',
		'<plist><dict><key>Name</key><string>unclosed<key>Other</key><string>value</string></dict></plist>', '<plist><dict/></plist>trailing']) {
		const h = harness(sample);
		await h.session.load();
		expect(h.info().error).toBeTruthy();
		await h.set(['other'], 'string', 'x', true);
		expect(h.writes).toEqual([]);
	}
	const h = harness(sample, withInfo('../../outside/Info.plist'));
	await h.session.load();
	expect(h.info().error).toBeTruthy();
	await h.set(['a'], 'string', 'x', true);
	expect(h.reads).toEqual([]);
	expect(h.writes).toEqual([]);
});
