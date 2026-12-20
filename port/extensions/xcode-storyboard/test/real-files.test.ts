import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { brokenConnections, openDocument } from '../lib/model.js';
import { applyEdits } from '../lib/xml.js';

// Reads (never copies) the documents of Xcode's own templates when Xcode is installed.
const templates = '/Applications/Xcode.app/Contents/Developer/Library/Xcode/Templates';
const found: string[] = [];
const scan = (dir: string, depth = 0) => {
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const stat = statSync(path);
		if (stat.isDirectory() && depth < 6) scan(path, depth + 1);
		else if (/\.(storyboard|xib)$/.test(name)) found.push(path);
	}
};
if (existsSync(templates)) scan(templates);

test.skipIf(found.length === 0)('every Xcode template document opens, has no broken connection, and a no-op is byte-identical', () => {
	expect(found.length).toBeGreaterThan(5);
	for (const path of found) {
		const text = readFileSync(path, 'utf8');
		const doc = openDocument(text);
		expect(applyEdits(text, []), path).toBe(text);
		expect(brokenConnections(doc).length, path).toBe(0);
		expect(doc.ids.size, path).toBeGreaterThan(0);
	}
});
