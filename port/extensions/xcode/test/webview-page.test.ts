import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const { page, makeNonce, escapeHtml } = require('../lib/webview-page');

test('the policy allows one nonce script, one style sheet and nothing else', () => {
	const nonce = makeNonce();
	const html = page({ nonce, cspSource: 'vscode-resource:', scriptUri: 'vscode-resource:/a.js', styleUri: 'vscode-resource:/a.css', title: 'T <x>' });
	const policy = /Content-Security-Policy" content="([^"]+)"/.exec(html)![1];
	expect(policy).toBe(`default-src 'none'; img-src vscode-resource:; style-src vscode-resource:; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`);
	expect(html).toContain('<title>T &lt;x&gt;</title>');
	expect(html.match(/<script/g)!.length).toBe(1);
	expect(html).not.toMatch(/unsafe-inline|unsafe-eval|onclick=/);
	expect(makeNonce()).not.toBe(nonce);
	expect(escapeHtml(`<"'&>`)).toBe('&lt;&quot;&#39;&amp;&gt;');
});

for (const name of ['target-settings', 'signing', 'schemes', '../../schemes/webview/editor']) {
	test(`the ${name} script never parses project values as HTML`, () => {
		const script = readFileSync(`${import.meta.dir}/../webview/${name}.js`, 'utf8');
		expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
	});
}
