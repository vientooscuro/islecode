import { afterAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compile, readReport } from '../lib/ibtool.js';
import { hasIbtool, scratch, warmUp } from './helpers';

warmUp();
const work = scratch();
afterAll(() => work.remove());

const warning = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.ibtool.document.warnings</key><dict><key>Cel-01-pqr</key><array><dict>
<key>affected-objects</key><array><string>Cel-01-pqr</string></array>
<key>message</key><string>Prototype table cells must have reuse identifiers</string>
<key>type</key><string>IBIssueTypeUnsupportedConfiguration</string></dict></array></dict>
<key>com.apple.ibtool.errors</key><array><dict><key>description</key><string>Failed &amp; broken</string></dict></array>
</dict></plist>`;

test('reads the report: issues with their objects', () => {
	const { issues } = readReport(warning);
	expect(issues).toEqual([
		{ severity: 'error', message: 'Failed & broken', objects: [], type: undefined },
		{ severity: 'warning', message: 'Prototype table cells must have reuse identifiers', objects: ['Cel-01-pqr'], type: 'IBIssueTypeUnsupportedConfiguration' },
	]);
	expect(readReport('not a plist').unparsed).toBe('not a plist');
});

test.skipIf(!hasIbtool)('ibtool compiles the fixture with no issue', async () => {
	const result = await compile(join(import.meta.dir, 'fixtures/Main.storyboard'), join(work.dir, 'Main.storyboardc'));
	expect(result.issues).toEqual([]);
	expect(result.ok).toBe(true);
});

test.skipIf(!hasIbtool)('ibtool names the object of a problem', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8').replace(' reuseIdentifier="Cell"', '');
	const result = await compile(work.write('Bad.storyboard', text), join(work.dir, 'Bad.storyboardc'));
	expect(result.ok).toBe(true);
	expect(result.issues.map(i => [i.severity, i.objects])).toEqual([['warning', ['Cel-01-pqr']]]);
});

test.skipIf(!hasIbtool)('ibtool reports an element it does not know as an error', async () => {
	const text = readFileSync(join(import.meta.dir, 'fixtures/Main.storyboard'), 'utf8').replace(/<label /, '<labelX ').replace(/<\/label>/, '</labelX>');
	const result = await compile(work.write('Bad2.storyboard', text), join(work.dir, 'Bad2.storyboardc'));
	expect(result.ok).toBe(false);
	expect(result.issues.some(i => i.severity === 'error')).toBe(true);
});
