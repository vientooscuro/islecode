import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as c from '../lib/codeconn.js';
import { codeProblems } from '../lib/problems.js';
import { openDocument } from '../lib/model.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');
const swift = `final class HomeViewController: UIViewController {\n    @IBOutlet weak var titleLabel: UILabel!\n    @IBAction func goTapped(_ sender: Any) {\n    }\n}\n` + 'a'.repeat(50000) + '\n';
const HOSTILE = ['(a+)+$', 'a'.repeat(5000) + '!', '(', ')', '[', '\\', '.*', 'x{99999}', 'a:b:(c', '$(rm -rf)', "x'; DROP", 'é', '', ' ', 'a b', '(?<n>a)\\k<n>', '*'.repeat(100), '1abc', 'a;b'];

// A name from a document is data: no pattern is ever built from it, and a bad one is skipped, in bounded time.
test('hostile names never throw, never match and never take long', () => {
	const start = performance.now();
	for (const name of HOSTILE) {
		expect(() => c.hasAction(swift, name), name).not.toThrow();
		expect(c.hasAction(swift, name), name).toBe(false);
		expect(c.hasMember(swift, 'HomeViewController', name), name).toBe(false);
		expect(c.hasMember(swift, name, 'titleLabel'), name).toBe(false);
		expect(c.declaresClass(swift, name), name).toBe(false);
		expect(c.findSwiftClass(swift, name), name).toBeUndefined();
		expect(() => c.swiftOutline(swift, 'HomeViewController', 'outlet', { name, type: 'UILabel' }), name).toThrow(/not a valid/);
		expect(() => c.swiftOutline(swift, 'HomeViewController', 'outlet', { name: 'ok', type: name }), name).toThrow(/not a valid/);
		expect(() => c.objcEdits({ h: '@interface A\n@end\n', m: undefined }, 'A', 'action', { name }), name).toThrow(/not a valid/);
	}
	expect(performance.now() - start).toBeLessThan(2000);
});

test('valid names still work and compare as plain strings', () => {
	expect(c.hasAction(swift, 'goTapped:')).toBe(true);
	expect(c.hasAction(swift, 'goTapped')).toBe(true);
	expect(c.hasAction(swift, 'got:')).toBe(false);
	expect(c.hasMember(swift, 'HomeViewController', 'titleLabel')).toBe(true);
	expect(c.hasMember(swift, 'HomeViewController', 'title')).toBe(false);
	expect(c.declaresClass(swift, 'Demo.HomeViewController')).toBe(true);
	expect(c.validSelector('a:b:')).toBe(true);
	expect(c.validSelector('(a+)+$')).toBe(false);
});

test('a hostile document is reported at its object and skipped by the Problems check', () => {
	const hostile = text.replace('selector="goTapped:"', 'selector="(a+)+$"').replace('property="titleLabel"', 'property="x{99999}"').replace('customClass="HomeViewController"', 'customClass="Home(ViewController"');
	const doc = openDocument(hostile);
	const start = performance.now();
	const found = codeProblems(doc, () => swift, c);
	expect(performance.now() - start).toBeLessThan(1000);
	expect(found.every((p: any) => p.severity)).toBe(true);
	expect(found.some((p: any) => /not a valid/.test(p.message))).toBe(true);
	const partly = text.replace('selector="goTapped:"', 'selector="(a+)+$"').replace('property="titleLabel"', 'property="x{99999}"');
	const messages = codeProblems(openDocument(partly), () => swift, c).map((p: any) => p.message);
	expect(messages.filter(m => /not a valid/.test(m)).length).toBeGreaterThanOrEqual(2);
	expect(messages.some(m => /is not declared/.test(m) && /\(a\+\)/.test(m))).toBe(false);
});

test('a hostile segue identifier, event or class never reaches code or a document unchecked', () => {
	const doc = openDocument(text);
	expect(() => c.connectionElement(doc, 'action', { source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'save', event: '"><x' })).toThrow(/not a valid/);
	expect(() => c.connectionElement(doc, 'outlet', { source: 'Btn-01-xyz', controller: 'Hom-e1-vc1', name: 'a b' })).toThrow(/not a valid/);
});
