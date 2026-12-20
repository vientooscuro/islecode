import { expect, test } from 'bun:test';
import { makeNonce, page } from '../lib/html.js';

test('the page allows one nonce and nothing remote', () => {
	const nonce = makeNonce();
	const html = page({ nonce, cspSource: 'https://x.invalid', scriptUris: ['https://x.invalid/a.js', 'https://x.invalid/b.js'], styleUri: 'https://x.invalid/s.css', title: 'A <b>' });
	expect(html).toContain(`default-src 'none'`);
	expect(html).toContain(`script-src 'nonce-${nonce}'`);
	expect(html).not.toContain('unsafe-inline');
	expect(html).not.toContain('unsafe-eval');
	expect(html).toContain('<title>A &lt;b&gt;</title>');
	expect(html.match(/<script nonce=/g)?.length).toBe(2);
	expect(makeNonce()).not.toBe(nonce);
});
