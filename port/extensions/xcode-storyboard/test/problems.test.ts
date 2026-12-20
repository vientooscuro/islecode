import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as codeconn from '../lib/codeconn.js';
import { issuesToProblems, structuralProblems, codeProblems } from '../lib/problems.js';
import { checkName, newStoryboard, newXib } from '../lib/templates.js';
import { openDocument, brokenConnections } from '../lib/model.js';

const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8');

test('a connection to a deleted view is a problem on that element', () => {
	expect(structuralProblems(openDocument(text))).toEqual([]);
	const doc = openDocument(text.replace('destination="Ttl-lb-001" id="Out-01-zab"', 'destination="Zzz-zz-zzz" id="Out-01-zab"'));
	const [problem] = structuralProblems(doc);
	expect(problem.message).toMatch(/titleLabel/);
	expect(doc.text.slice(problem.start, problem.end)).toContain('Out-01-zab');
	expect(brokenConnections(doc)).toHaveLength(1);
});

test('an outlet or action missing from the class is a warning', () => {
	const doc = openDocument(text);
	const swift = 'class HomeViewController: UIViewController {\n    @IBOutlet weak var titleLabel: UILabel!\n}\n';
	const problems = codeProblems(doc, (name: string) => (name === 'HomeViewController' ? swift : undefined), codeconn);
	expect(problems.map((p: any) => p.message)).toEqual(['The outlet "rows" is not declared in HomeViewController.', 'The outlet "rows" is not declared in HomeViewController.', 'The action "goTapped:" is not declared in HomeViewController.']);
	expect(codeProblems(doc, () => undefined, codeconn)).toEqual([]);
});

test('ibtool issues land on the object they name, errors first', () => {
	const doc = openDocument(text);
	const problems = issuesToProblems(doc, [{ severity: 'warning', message: 'w', objects: ['Cel-01-pqr'] }, { severity: 'error', message: 'e', objects: [] }]);
	expect(problems.map((p: any) => p.severity)).toEqual(['error', 'warning']);
	expect(doc.text.slice(problems[1].start, problems[1].start + 14)).toBe('<tableViewCell');
});

test('new documents parse and are well formed', () => {
	const storyboard = openDocument(newStoryboard());
	expect(storyboard.kind).toBe('storyboard');
	expect(storyboard.scenes).toHaveLength(1);
	expect(storyboard.initialViewController).toBe(storyboard.scenes[0].controller.id);
	expect(openDocument(newXib()).topLevel).toHaveLength(3);
	expect(() => checkName('../x')).toThrow();
	expect(checkName('My Screen')).toBe('My Screen');
});
