import { expect, test } from 'bun:test';
import { makeNonce, page } from '../html.js';

test('the page has a strict policy and no inline code', () => {
	const nonce = makeNonce();
	const html = page({ nonce, cspSource: 'https://x.vscode-cdn.net', scriptUris: ['https://x/a.js', 'https://x/b.js'], styleUri: 'https://x/a.css', title: '<b>"t"</b>', body: '<div id="app"></div>' });
	const policy = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1];
	expect(policy).toBe(`default-src 'none'; img-src https://x.vscode-cdn.net; style-src https://x.vscode-cdn.net; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`);
	expect(html).toContain(`<script nonce="${nonce}" src="https://x/a.js"></script>\n<script nonce="${nonce}" src="https://x/b.js"></script>`);
	expect(html).not.toMatch(/<script(?![^>]*src=)/);
	expect(html).not.toMatch(/\sstyle=|<style|\son[a-z]+=/);
	expect(html).toContain('<title>&lt;b&gt;&quot;t&quot;&lt;/b&gt;</title>');
});

test('nonces are unique and unguessable in length', () => {
	const a = makeNonce();
	expect(a).not.toBe(makeNonce());
	expect(a).toMatch(/^[A-Za-z0-9_-]{22,}$/);
});
