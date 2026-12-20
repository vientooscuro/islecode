import { expect, test } from 'bun:test';
const { validatePageMessage } = require('../lib/panel-messages');
const { page } = require('../lib/page');

test('page messages are checked field by field', () => {
	expect(validatePageMessage({ type: 'touch', phase: 'down', x: 3, y: 4, extra: 1 })).toEqual({ type: 'touch', phase: 'down', x: 3, y: 4 });
	for (const bad of [{ type: 'touch', phase: 'down', x: NaN, y: 1 }, { type: 'touch', phase: 'hover', x: 1, y: 1 }, { type: 'scroll', x: 1, y: 1, dx: 1e9, dy: 0 }, { type: 'select', id: 5 }, { type: 'options', scheme: 'x', orientation: 'auto', category: 'default' }, { type: 'nope' }, null, 'x']) {
		expect(validatePageMessage(bad)).toBeUndefined();
	}
	expect(validatePageMessage({ type: 'options', scheme: 'dark', orientation: 'landscape', category: 'xLarge' })).toBeTruthy();
});

test('the page allows one nonce script and no network', () => {
	const html = page({ nonce: 'N', cspSource: 'vscode-webview:', scriptUri: 'a.js', styleUri: 'a.css', title: '<x>' });
	expect(html).toContain("default-src 'none'");
	expect(html).toContain("script-src 'nonce-N'");
	expect(html).not.toMatch(/https?:/);
	expect(html).toContain('&lt;x&gt;');
});
