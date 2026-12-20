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

test('the crashed thread opens with linked symbols, separate queues and collapsed images', async () => {
	const crash = require('../lib/crash');
	const parsed = crash.parseIps(await Bun.file(`${import.meta.dir}/fixtures/crash.ips`).text());
	const thread = parsed.report.threads[0];
	thread.triggered = false;
	parsed.report.threads.unshift({ name: '<worker>', frames: [] });
	parsed.report.faultingThread = 1;
	const { imageIndex, imageOffset } = thread.frames[4];
	const symbols = new Map([[imageIndex, new Map([[imageOffset, { symbol: 'explode(<Array>)', file: '/src/Task.swift', line: 12 }]])]]);
	const html = h.page({ ...base, report: crash.sections(parsed, { symbols }) });
	expect(html).toContain('EXC_BREAKPOINT (SIGTRAP)');
	expect(html).toContain('&lt;worker&gt;');
	expect(html).toContain('com.apple.main-thread');
	expect(html.match(/<details[^>]* open>/g)).toHaveLength(1);
	expect(html).toContain('<details class="crashed" open>');
	expect(html).toContain('Thread 1');
	expect(html).toContain('explode(&lt;Array&gt;)');
	expect(html).toContain('data-file="/src/Task.swift" data-line="12"');
	expect(html).toContain('Binary Images');
	expect(html).not.toContain('line one');
});

test('invalid reports offer text recovery without symbolication', () => {
	const html = h.page({ ...base, invalid: true });
	expect(html).toContain('data-action="symbolicate" disabled');
	expect(html).toContain('data-action="chooseDsym" disabled');
	expect(html).toContain('data-action="openText">Open as Text');
});
