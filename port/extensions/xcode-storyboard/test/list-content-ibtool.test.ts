import { afterAll, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listContentOf } from '../lib/cell-fields.js';
import { capture } from '../lib/exec.js';
import { readReport } from '../lib/ibtool.js';
import { brokenConnections, openDocument } from '../lib/model.js';
import { setField } from '../lib/props.js';
import { addObject, addScene, changeTableMode } from '../lib/structure.js';
import { newStoryboard } from '../lib/templates.js';
import { applyEdits, attr } from '../lib/xml.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

test.skipIf(!hasIbtool)('ibtool retains all static list styles, symbol scale, spacing and converted labels', async () => {
	let doc = openDocument(newStoryboard());
	const apply = edits => { doc = openDocument(applyEdits(doc.text, edits)); };
	const edit = (id: string, key: string, value: unknown) => apply(setField(doc, doc.objects.get(id)!, key, value));
	const scene = addScene(doc, 'tableViewController');
	apply(scene.edits);
	const table = doc.objects.get(scene.id)!.children.find(item => item.tag === 'tableView')!;
	apply(changeTableMode(doc, table.id, 'static').edits);
	edit(table.id, 'contentViewInsetsToSafeArea', false);
	const section = doc.objects.get(table.id)!.children.find(item => item.tag === 'tableViewSection')!;
	const add = () => {
		const row = addObject(doc, section.id, 'tableViewCell');
		apply(row.edits);
		return row.id;
	};
	const expected = new Map();
	for (const style of ['cell', 'subtitleCell', 'valueCell', 'plainHeader', 'plainFooter', 'groupedHeader', 'groupedFooter',
		'sidebarCell', 'sidebarSubtitleCell', 'sidebarHeader', 'accompaniedSidebarCell', 'accompaniedSidebarSubtitleCell']) {
		const id = expected.size ? add() : section.children[0].id;
		edit(id, 'style', style);
		if (style === 'cell') {
			edit(id, 'configurationText', 'Title & subtitle');
			edit(id, 'configurationSecondaryText', 'First\nSecond');
			edit(id, 'configurationImageSystemName', 'heart.fill');
			edit(id, 'configurationImageSymbolScale', 'large');
			edit(id, 'prefersSideBySideTextAndSecondaryText', true);
			edit(id, 'imageToTextPadding', 13);
			edit(id, 'textToSecondaryTextHorizontalPadding', 7.5);
			edit(id, 'textToSecondaryTextVerticalPadding', -1);
		}
		expected.set(id, listContentOf(doc.objects.get(id)!.el, doc.text));
	}
	const legacy = add();
	edit(legacy, 'style', 'subtitleCell');
	edit(legacy, 'configurationText', 'Legacy');
	edit(legacy, 'configurationImageSystemName', 'book.fill');
	edit(legacy, 'style', 'IBUITableViewCellStyleSubtitle');
	const source = work.write('Lists.storyboard', doc.text);
	const serialized = join(work.dir, 'Written.storyboard');
	const compiled = join(work.dir, 'Lists.storyboardc');
	const result = await capture('xcrun', ['ibtool', '--warnings', '--errors', '--notices', '--write', serialized, '--compile', compiled, source]);
	expect(result.code, result.stdout + result.stderr).toBe(0);
	expect(existsSync(compiled)).toBe(true);
	expect(readReport(result.stdout).issues).toEqual([]);
	doc = openDocument(readFileSync(serialized, 'utf8'));
	expect(attr(doc.objects.get(table.id)!.el, 'contentViewInsetsToSafeArea')).toBe('NO');
	for (const [id, content] of expected) expect(listContentOf(doc.objects.get(id)!.el, doc.text)).toEqual(content);
	const row = doc.objects.get(legacy)!.el;
	expect(attr(doc.objects.get(attr(row, 'textLabel'))!.el, 'text')).toBe('Legacy');
	expect(attr(doc.objects.get(attr(row, 'detailTextLabel'))!.el, 'text')).toBe('Subtitle');
	expect(doc.objects.get(attr(row, 'imageView'))!.tag).toBe('imageView');
	expect(doc.duplicates).toBeUndefined();
	expect(brokenConnections(doc)).toEqual([]);
}, 30000);
