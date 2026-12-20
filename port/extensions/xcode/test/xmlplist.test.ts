import { expect, test } from 'bun:test';

const { parse, serialize, dictGet, dictSet, dictRemove, toJs } = require('../lib/xmlplist');

const SAMPLE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>aps-environment</key>
	<string>development</string>
	<key>com.apple.security.application-groups</key>
	<array>
		<string>group.a &amp; b</string>
	</array>
	<key>flag</key>
	<true/>
	<key>n</key>
	<integer>3</integer>
	<key>blob</key>
	<data>AAEC</data>
	<key>empty</key>
	<dict/>
</dict>
</plist>
`;

test('a typical file round-trips byte for byte', () => {
	expect(serialize(parse(SAMPLE))).toBe(SAMPLE);
});

test('read as plain values; unknown elements are kept', () => {
	expect(toJs(parse(SAMPLE).root)).toEqual({ 'aps-environment': 'development', 'com.apple.security.application-groups': ['group.a & b'], flag: true, n: 3, blob: { raw: '<data>AAEC</data>' }, empty: {} });
});

test('set, replace and remove keys; a new key goes last; strings are escaped', () => {
	const doc = parse(SAMPLE);
	dictSet(doc.root, 'com.apple.developer.associated-domains', { t: 'array', items: [{ t: 'string', v: 'applinks:example.com' }, { t: 'string', v: '<x>' }] });
	dictSet(doc.root, 'aps-environment', { t: 'string', v: 'production' });
	dictRemove(doc.root, 'flag');
	const out = serialize(doc);
	expect(out).toContain('<string>production</string>');
	expect(out).toContain('<string>applinks:example.com</string>');
	expect(out).toContain('<string>&lt;x&gt;</string>');
	expect(out).not.toContain('flag');
	expect(dictGet(parse(out).root, 'aps-environment').v).toBe('production');
});

test('an empty file or a bplist is refused, not guessed', () => {
	expect(() => parse('')).toThrow();
	expect(() => parse('bplist00\u0000')).toThrow(/binary/);
});

test('a new empty document', () => {
	const doc = parse(serialize({ root: { t: 'dict', entries: [] } }));
	expect(toJs(doc.root)).toEqual({});
});
