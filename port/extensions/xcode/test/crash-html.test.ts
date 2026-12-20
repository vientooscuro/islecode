import { expect, test } from 'bun:test';
const h = require('../lib/crash-html');

const base = { nonce: 'N0NCE', cspSource: 'vscode-resource:', text: 'line one\nframe (/w/A.swift:3)\n', links: [{ line: 1, start: 7, end: 18, file: '/w/A.swift', fileLine: 3 }], status: '' };

test('the text is escaped, so a report cannot inject markup', () => {
	const html = h.page({ ...base, text: '<script>alert(1)</script>\n', links: [] });
	expect(html).not.toContain('<script>alert(1)');
	expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
});

test('the page allows only its own nonce for script and style', () => {
	const html = h.page(base);
	expect(html).toContain("default-src 'none'");
	expect(html).toContain("script-src 'nonce-N0NCE'");
	expect(html).toContain("style-src 'nonce-N0NCE'");
	expect(html.match(/<script nonce="N0NCE">/g)).toHaveLength(1);
});

test('a link carries its file and line as data, escaped', () => {
	const html = h.page({ ...base, text: 'x (/w/A"b.swift:3)\n', links: [{ line: 0, start: 3, end: 16, file: '/w/A"b.swift', fileLine: 3 }] });
	expect(html).toContain('<a href="#" data-file="/w/A&quot;b.swift" data-line="3">/w/A&quot;b.swift:3</a>');
});

test('the toolbar offers the three actions and shows the status', () => {
	const html = h.page({ ...base, status: 'No dSYM for <x>' });
	for (const part of ['data-action="symbolicate"', 'data-action="chooseDsym"', 'data-action="openText"', 'No dSYM for &lt;x&gt;']) expect(html).toContain(part);
});
