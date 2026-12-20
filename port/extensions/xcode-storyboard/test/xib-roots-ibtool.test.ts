import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { parsePlist } from '../lib/plistread.js';
import { setField } from '../lib/props.js';
import { addObject, addTopLevel, deleteObject, topLevelKinds } from '../lib/structure.js';
import { newXib } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const query = work.write('Window.plist', `<plist version="1.0"><dict>
	<key>IBUIWindow</key><array><string>visibleAtLaunch</string><string>resizesToFullScreen</string></array>
</dict></plist>`);

for (const platform of ['iOS', 'tvOS']) {
	test.skipIf(!hasIbtool)(`ibtool reopens ${platform} XIB library roots and reads window launch options`, async () => {
		let text = newXib();
		if (platform === 'tvOS') {
			text = text.replace('com.apple.InterfaceBuilder3.CocoaTouch.XIB', 'com.apple.InterfaceBuilder.AppleTV.XIB')
				.replace('iOS.CocoaTouch', 'AppleTV').replace('identifier="iOS"', 'identifier="tvOS"').replace(/<device [^>]+\/>/, '');
			const template = openDocument(text);
			text = applyEdits(text, deleteObject(template, template.topLevel.find(entry => entry.tag === 'view').id));
		}
		const roots = new Map<string, string>();
		const insert = (kind: string) => {
			const { id, edits } = addTopLevel(openDocument(text), kind);
			text = applyEdits(text, edits);
			if (kind === 'externalObject') {
				const doc = openDocument(text);
				text = applyEdits(text, setField(doc, doc.objects.get(id), 'externalIdentifier', 'Cache'));
			}
			roots.set(id, kind);
			return id;
		};
		const win = insert('window');
		const field = (key: string, value: unknown) => {
			const doc = openDocument(text);
			text = applyEdits(text, setField(doc, doc.objects.get(win), key, value));
		};
		field('visibleAtLaunch', true);
		field('resizesToFullScreen', false);
		if (platform === 'iOS') {
			field('useSafeAreaLayoutGuide', true);
			field('useKeyboardLayoutGuide', true);
		}
		const label = addObject(openDocument(text), win, 'label');
		text = applyEdits(text, label.edits);
		for (const kind of topLevelKinds(openDocument(text))) insert(kind);
		const source = work.write(platform + '.xib', text);
		const saved = join(work.dir, platform + '-saved.xib');
		const compiled = join(work.dir, platform + '.nib');
		const args = ['ibtool', '--errors', '--warnings', '--notices'];
		const result = await capture('xcrun', [...args, '--upgrade', '--write', saved, '--compile', compiled, source]);
		expect(result.code, result.stdout + result.stderr).toBe(0);
		expect(readReport(result.stdout)).toEqual({ issues: [] });
		expect(existsSync(compiled)).toBeTrue();
		const reopened = await capture('xcrun', [...args, '--objects', '--export', query, saved]);
		expect(reopened.code, reopened.stdout + reopened.stderr).toBe(0);
		expect(readReport(reopened.stdout)).toEqual({ issues: [] });
		const report = parsePlist(reopened.stdout);
		const values = report['com.apple.ibtool.document.export'];
		expect(values[win]).toEqual({ visibleAtLaunch: true, resizesToFullScreen: false });
		const doc = openDocument(readFileSync(saved, 'utf8'));
		expect(doc.duplicates).toBeUndefined();
		expect(brokenConnections(doc)).toEqual([]);
		expect(doc.objects.get(label.id)?.parent.id).toBe(win);
		for (const [id, kind] of roots) {
			expect(report['com.apple.ibtool.document.objects'][id], kind).toBeDefined();
			const entry = doc.topLevel.find(entry => entry.id === id);
			if (kind === 'externalObject') {
				expect(entry?.tag).toBe('placeholder');
				expect(attr(entry.el, 'placeholderIdentifier')).toBe('Cache');
			} else expect(entry?.tag, kind).toBe(kind);
			if (kind === 'window' && id !== win) expect(values[id]).toEqual({ visibleAtLaunch: false, resizesToFullScreen: true });
		}
		if (platform === 'iOS') {
			const guides = doc.objects.get(win).children.filter(entry => entry.kind === 'guide');
			expect(guides.map(entry => attr(entry.el, 'key')).sort()).toEqual(['keyboard', 'safeArea']);
		}
	}, 30000);
}
