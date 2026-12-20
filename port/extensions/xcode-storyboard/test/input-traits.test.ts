import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { inspect } from '../lib/inspect.js';
import { openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject } from '../lib/structure.js';
import { newXib } from '../lib/templates.js';
import { applyEdits } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();

const input = (tag: string, attrs = '', children = '') => `<document targetRuntime="iOS.CocoaTouch"><objects>
	<${tag} id="field"><textInputTraits key="textInputTraits"${attrs}>${children}</textInputTraits></${tag}>
</objects></document>`;
function field(text: string, key: string) {
	return inspect(openDocument(text), 'field')!.sections.flatMap(section => section.fields).find(field => field.id === key);
}
function edit(text: string, key: string, value: unknown, id = 'field') {
	const doc = openDocument(text);
	return applyEdits(text, setField(doc, doc.objects.get(id), key, value));
}

test('text inputs expose the Xcode content types and retain existing unrecognized values', () => {
	for (const tag of ['textField', 'textView', 'searchBar']) {
		const text = input(tag);
		const content = field(text, 'textContentType')!;
		expect(content.value).toBe('');
		expect(content.type).toBe('enum');
		expect(content.labels['one-time-code']).toBe('One Time Code');
		expect(content.labels['address-level1+2']).toBe('City and State');
		expect(content.labels['cc-exp-month']).toBe('Credit Card Expiration Month');
		const edited = edit(text, 'textContentType', 'new-password');
		expect(edited).toContain('textContentType="new-password"');
		expect(edit(edited, 'textContentType', '')).toBe(text);
		expect(() => edit(text, 'textContentType', 'newPassword')).toThrow();
		const unknown = input(tag, ' textContentType="future-mode"');
		expect(field(unknown, 'textContentType')!.values).toContain('future-mode');
		expect(edit(unknown, 'textContentType', 'future-mode')).toBe(unknown);
		expect(edit(unknown, 'autocapitalizationType', 'words')).toContain('textContentType="future-mode"');
	}
});

test('input traits normalize IB keyboard names and reset defaults without discarding siblings', () => {
	const source = input('textField', ' other="keep"');
	expect(field(source, 'autocapitalizationType')!.value).toBe('none');
	expect(field(source, 'keyboardType')!.value).toBe('default');
	for (const [key, value, raw] of [
		['keyboardType', 'asciiCapable', 'alphabet'],
		['keyboardType', 'asciiCapableNumberPad', 'ASCIICapableNumberPad'],
		['keyboardAppearance', 'dark', 'alert'],
	]) {
		const out = edit(source, key, value);
		expect(out).toContain(`${key}="${raw}"`);
		expect(field(out, key)!.value).toBe(value);
		expect(edit(out, key, 'default')).toBe(source);
	}
	expect(field(input('searchBar', ' keyboardType="ASCIICapable"'), 'keyboardType')!.value).toBe('asciiCapable');
	expect(() => edit(input('textField', ' ref="other"'), 'keyboardType', 'URL')).toThrow();
	const keyless = source.replace(' key="textInputTraits"', '');
	expect(edit(keyless, 'keyboardType', 'URL')).toBe(keyless.replace('other="keep"', 'other="keep" keyboardType="URL"'));
	expect(() => edit(keyless.replace('</textField>', '<textInputTraits key="textInputTraits"/></textField>'), 'keyboardType', 'URL')).toThrow();
	expect(() => edit(input('textView', '', '<reference key="textContentType" ref="other"/>'), 'textContentType', 'name')).toThrow();
});

test('the password descriptor is editable for New Password and migrates legacy keyed strings safely', () => {
	const rule = 'minlength: 12;';
	const legacy = `<string key="passwordRules">${rule}</string>`;
	const canonical = `<passwordRules key="passwordRules" passwordRulesDescriptor="${rule}"/>`;
	expect(edit(input('textField', ' textContentType="new-password"'), 'passwordRules', rule)).toContain(canonical);
	for (const tag of ['textField', 'textView', 'searchBar']) {
		const text = input(tag, ' secureTextEntry="YES"', legacy);
		expect(field(text, 'passwordRules')!.value).toBe(rule);
		expect(edit(text, 'passwordRules', rule)).toBe(text.replace(legacy, canonical));
		const existing = input(tag, '', canonical.replace('/>', ' future="yes"/>'));
		expect(edit(existing, 'passwordRules', 'minlength: 8;')).toBe(existing.replace(rule, 'minlength: 8;'));
		expect(() => edit(existing, 'passwordRules', '')).toThrow();
		expect(() => edit(input(tag, '', legacy + canonical), 'passwordRules', rule)).toThrow();
		expect(() => edit(input(tag, '', legacy.replace('<string ', '<string id="other" ')), 'passwordRules', rule)).toThrow();
	}
	expect(() => edit(input('searchBar', ' secureTextEntry="YES"'), 'passwordRules', rule)).toThrow();
});

test.skipIf(!hasIbtool)('ibtool reopens text inputs and resolves the password descriptor and keyboard values', async () => {
	let text = newXib();
	const root = openDocument(text).topLevel.find(entry => entry.tag === 'view').id;
	const cases = [
		['textField', 'new-password', 'asciiCapable', 1],
		['textView', 'one-time-code', 'asciiCapableNumberPad', 11],
		['searchBar', 'address-level1+2', 'emailAddress', 7],
	] as const;
	const ids = cases.map(([tag, contentType, keyboard]) => {
		const next = addObject(openDocument(text), root, tag);
		text = applyEdits(text, next.edits);
		text = edit(text, 'textContentType', contentType, next.id);
		text = edit(text, 'keyboardType', keyboard, next.id);
		text = edit(text, 'keyboardAppearance', 'dark', next.id);
		return next.id;
	});
	const rule = 'minlength: 12; required: upper;';
	text = edit(text, 'passwordRules', rule, ids[0]);
	const work = scratch();
	try {
		const written = join(work.dir, 'Reopened.xib');
		const compiled = join(work.dir, 'Input.nib');
		const result = await capture('xcrun', ['ibtool', '--errors', '--warnings', '--notices', '--write', written,
			'--compile', compiled, work.write('Input.xib', text)]);
		expect(result.code, result.stdout + result.stderr).toBe(0);
		expect(readReport(result.stdout).issues).toEqual([]);
		expect(existsSync(compiled)).toBe(true);
		const query = cases.map(([tag]) => {
			const keys = ['textContentType', 'keyboardType', 'keyboardAppearance'];
			if (tag === 'textField') keys.push('ibInspectedPasswordRulesDescriptor');
			return `<key>IBUI${tag[0].toUpperCase()}${tag.slice(1)}</key><array>${keys.map(key => `<string>textInputTraits.${key}</string>`).join('')}</array>`;
		}).join('');
		const exported = await capture('xcrun', ['ibtool', '--export', work.write('Fields.plist', `<plist version="1.0"><dict>${query}</dict></plist>`), written]);
		expect(exported.code, exported.stdout + exported.stderr).toBe(0);
		const data = parsePlist(exported.stdout)['com.apple.ibtool.document.export'];
		const doc = openDocument(readFileSync(written, 'utf8'));
		for (const [index, id] of ids.entries()) {
			const [, type, keyboard, number] = cases[index];
			const fields = inspect(doc, id)!.sections.flatMap(section => section.fields);
			expect(fields.find(f => f.id === 'keyboardType')?.value).toBe(keyboard);
			expect(fields.find(f => f.id === 'keyboardAppearance')?.value).toBe('dark');
			expect(data[id]['textInputTraits.keyboardType']).toBe(number);
			expect(data[id]['textInputTraits.keyboardAppearance']).toBe(1);
			expect(data[id]['textInputTraits.textContentType']).toBe(type);
		}
		expect(data[ids[0]]['textInputTraits.ibInspectedPasswordRulesDescriptor']).toBe(rule);
	} finally {
		work.remove();
	}
}, 30000);
