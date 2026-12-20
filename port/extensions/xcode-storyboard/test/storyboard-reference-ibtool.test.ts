import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addSegue } from '../lib/codeconn.js';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { brokenConnections, openDocument, segues } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addScene } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

test.skipIf(!hasIbtool)('ibtool compiles reference scenes and retains their target, identity, presentation and incoming segue', async () => {
	let doc = openDocument(newStoryboard());
	const first = addScene(doc, 'viewControllerPlaceholder');
	doc = openDocument(applyEdits(doc.text, first.edits));
	const { id, edits } = addScene(doc, 'viewControllerPlaceholder');
	doc = openDocument(applyEdits(doc.text, edits));
	const fields = {
		storyboardName: 'Shop', referencedIdentifier: 'Details', bundleIdentifier: 'org.example.Shop',
		storyboardIdentifier: 'Bridge', userLabel: 'Favourite', restorationIdentifier: 'Saved',
		customClass: 'ShopClass', customModule: 'ShopKit', customModuleProvider: 'target',
		title: 'Shop details', modalPresentationStyle: 'fullScreen', modalTransitionStyle: 'flipHorizontal',
		definesPresentationContext: true, providesPresentationContextTransitionStyle: true,
		hidesBottomBarWhenPushed: true, useStoryboardIdentifierAsRestorationIdentifier: true,
	};
	for (const [key, value] of Object.entries(fields)) {
		doc = openDocument(applyEdits(doc.text, setField(doc, doc.objects.get(id)!, key, value)));
	}
	const segue = addSegue(doc, { from: doc.initialViewController!, to: id, kind: 'show', identifier: 'Open' });
	const source = work.write('Main.storyboard', applyEdits(doc.text, segue));
	const serialized = join(work.dir, 'Written.storyboard');
	const compiled = join(work.dir, 'Main.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--warnings', '--errors', '--notices', '--write', serialized, '--compile', compiled, source]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	const saved = openDocument(readFileSync(serialized, 'utf8'));
	expect(saved.objects.get(first.id)!.reference).toEqual({ storyboard: '', identifier: '', bundle: '' });
	const ref = saved.objects.get(id)!;
	for (const [key, value] of Object.entries(fields)) expect(attr(ref.el, key), key).toBe(value === true ? 'YES' : value);
	expect(ref.scene.controller).toBe(ref);
	expect(segues(saved).find(link => link.connection.identifier === 'Open')!.to).toBe(ref);
	expect(brokenConnections(saved)).toEqual([]);
}, 30000);
