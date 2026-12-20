// The real page with its nonce script in an isolated headless browser, fed the messages the host sends.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { page } = require('../lib/page');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'metal-sandbox-page-'));
	try {
		const nonce = 'testMetalSandboxPage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', scriptUri: uri('sandbox.js'), styleUri: uri('sandbox.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			let state;
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m), getState: () => state, setState: s => (state = s) });
			document.body.className = 'vscode-dark';
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const app = document.querySelector('#app');
			const $ = selector => app.querySelector(selector);
			const $$ = selector => [...app.querySelectorAll(selector)];
			const tick = () => new Promise(resolve => setTimeout(resolve, 20));
			// A solid image as the helper would send it: base64 PNG without the data: prefix.
			const png = (width, height, color) => {
				const canvas = document.createElement('canvas');
				canvas.width = width;
				canvas.height = height;
				const context = canvas.getContext('2d');
				context.fillStyle = color;
				context.fillRect(0, 0, width, height);
				return canvas.toDataURL('image/png').split(',')[1];
			};
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				document.body.textContent = JSON.stringify(results);
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', () => setup + '<script nonce=').replace('</body>', () => run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1000,700', '--virtual-time-budget=10000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 30000 });
		expect(result.status).toBe(0);
		const body = /<body[^>]*>([^<]+)<\/body>/.exec(result.stdout)?.[1] ?? 'null';
		const entities: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&nbsp;': '\u00a0', '&amp;': '&' };
		const parsed = JSON.parse(body.replace(/&(?:lt|gt|quot|nbsp|amp);/g, entity => entities[entity]));
		expect(parsed?.error).toBeUndefined();
		return parsed;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const MODEL = `{
	type: 'model', file: 'k.metal',
	kernels: [
		{ name: 'tint', kind: 'compute', kindLabel: 'Compute', line: 4, inputs: ['src', 'mask'], outputs: ['dst', 'debug'] },
		{ name: 'shade', kind: 'ci-color', kindLabel: 'Core Image Color', line: 9, inputs: ['s'], outputs: ['Output'] },
	],
	unsupported: [{ name: 'bad', line: 12, reason: 'data is a pointer.' }],
	selected: 'tint',
	controls: [
		{ key: 'b0.amount', label: 'p.amount', kind: 'float', type: 'float', count: 1, columns: 1, rows: 1, default: 0.5, step: 0.01, components: [] },
		{ key: 'b0.tintColor', label: 'p.tintColor', kind: 'float', type: 'float3', count: 3, columns: 1, rows: 3, default: [1, 1, 1], step: 0.01, color: true, components: ['x', 'y', 'z'] },
		{ key: 'b0.steps', label: 'p.steps', kind: 'int', type: 'int', count: 1, columns: 1, rows: 1, default: 1, step: 1, min: -10, max: 10, components: [] },
		{ key: 'b0.on', label: 'p.on', kind: 'bool', type: 'bool', count: 1, columns: 1, rows: 1, default: false, step: 1, components: [] },
		{ key: 'b0.m', label: 'p.m', kind: 'float', type: 'float2x2', count: 4, columns: 2, rows: 2, default: [1, 0, 0, 1], step: 0.01, components: ['[0][0]', '[0][1]', '[1][0]', '[1][1]'] },
		{ key: 'b0.opaque', label: 'p.opaque', kind: 'unknown', type: 'Opaque', readonly: true },
	],
	values: { 'b0.amount': 2.5, 'b0.tintColor': [1, 0.5, 0], 'b0.steps': 3, 'b0.on': true, 'b0.m': [1, 2, 3, 4] },
	inputs: [{ pattern: 'face', width: 512, height: 512 }, { file: '/w/photo.heic', label: 'photo.heic' }],
	size: { input: 0 },
	patterns: [{ id: 'gradient', label: 'Gradient' }, { id: 'face', label: 'Face' }],
	sizes: [[512, 512], [1024, 1024]],
}`;

test.skipIf(!existsSync(chrome))('the model draws the kernel picker, inputs, output size, every kind of control and the unsupported list', () => {
	const results = check(`
		message(${MODEL});
		await tick();
		results.ready = sent[0];
		results.kernels = $$('.kernel option').map(option => option.value + (option.selected ? '*' : ''));
		results.kind = $('.kind').textContent;
		results.patterns = $$('.pattern').map(select => select.value);
		results.patternSizeDisabled = $$('.pattern-size').map(select => select.disabled);
		results.outputSize = [...$('.output-size').options].map(option => option.textContent + (option.selected ? '*' : ''));
		results.labels = $$('.control label').map(label => label.textContent);
		const amount = $('.control[data-key="b0.amount"]');
		results.slider = [amount.querySelector('input[type=range]').min, amount.querySelector('input[type=range]').max, amount.querySelector('input[type=range]').value];
		results.color = $('.control[data-key="b0.tintColor"] input[type=color]').value;
		results.matrix = $$('.control[data-key="b0.m"] input[type=number]').map(input => input.value);
		results.checked = $('.control[data-key="b0.on"] input[type=checkbox]').checked;
		results.readonly = $('.control[data-key="b0.opaque"] .readonly').textContent;
		results.unsupported = [$('.unsupported summary').textContent, $('.unsupported li').textContent];
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.kernels).toEqual(['tint*', 'shade']);
	expect(results.kind).toBe('Compute');
	expect(results.patterns).toEqual(['face', 'file']);
	expect(results.patternSizeDisabled).toEqual([false, true]);
	expect(results.outputSize).toEqual(['Same as src*', 'Same as mask', '512 × 512', '1024 × 1024']);
	expect(results.labels).toEqual(['p.amount', 'p.tintColor', 'p.steps', 'p.on', 'p.m', 'p.opaque']);
	expect(results.slider).toEqual(['0', '5', '2.5']);
	expect(results.color).toBe('#ff8000');
	// Rows of a column-major matrix: [0][0] [1][0] / [0][1] [1][1].
	expect(results.matrix).toEqual(['1', '3', '2', '4']);
	expect(results.checked).toBe(true);
	expect(results.readonly).toBe('Opaque (zero)');
	expect(results.unsupported).toEqual(['Not Runnable (1)', 'bad data is a pointer.']);
});

test.skipIf(!existsSync(chrome))('controls, inputs, output size, kernel choice and Run post what the host expects', () => {
	const results = check(`
		message(${MODEL});
		await tick();
		const set = (selector, value, event = 'input') => { const node = $(selector); node.value = value; node.dispatchEvent(new Event(event)); };
		set('.control[data-key="b0.amount"] input[type=range]', '0.25');
		set('.control[data-key="b0.tintColor"] input[type=color]', '#00ff00');
		set('.control[data-key="b0.steps"] input[type=number]', '7');
		set('.control[data-key="b0.steps"] input[type=number]', '');
		$('.control[data-key="b0.on"] input[type=checkbox]').click();
		set('.control[data-key="b0.m"] input[type=number]:nth-child(2)', '9');
		$$('.pattern')[0].value = 'gradient';
		$$('.pattern')[0].dispatchEvent(new Event('change'));
		$$('.pattern-size')[0].value = '1024x1024';
		$$('.pattern-size')[0].dispatchEvent(new Event('change'));
		$$('.pattern')[1].value = 'pick';
		$$('.pattern')[1].dispatchEvent(new Event('change'));
		set('.output-size', '512x512', 'change');
		set('.output-size', 'input:1', 'change');
		set('.kernel', 'shade', 'change');
		$('[data-action="run"]').click();
		$('[data-action="reset"]').click();
		$('.unsupported a').click();
		results.sent = sent.slice(1);
		results.pickedBack = $$('.pattern')[1].value;
	`);
	expect(results.sent).toEqual([
		{ type: 'value', key: 'b0.amount', value: 0.25 },
		{ type: 'value', key: 'b0.tintColor', value: [0, 1, 0] },
		{ type: 'value', key: 'b0.steps', value: 7 },
		{ type: 'value', key: 'b0.on', value: false },
		{ type: 'value', key: 'b0.m', value: [1, 2, 9, 4] },
		{ type: 'input', index: 0, source: { pattern: 'gradient', width: 512, height: 512 } },
		{ type: 'input', index: 0, source: { pattern: 'gradient', width: 1024, height: 1024 } },
		{ type: 'input', index: 1, pick: true },
		{ type: 'size', size: { width: 512, height: 512 } },
		{ type: 'size', size: { input: 1 } },
		{ type: 'select', name: 'shade' },
		{ type: 'run' },
		{ type: 'reset' },
		{ type: 'reveal', line: 12 },
	]);
	expect(results.pickedBack).toBe('file');
});

test.skipIf(!existsSync(chrome))('a result shows the output, the input, their difference, the GPU time and the probe', () => {
	const results = check(`
		message(${MODEL});
		message({ type: 'status', text: 'Running tint...', busy: true });
		results.busy = $('.status').classList.contains('busy');
		message({ type: 'result', kernel: 'tint', width: 2048, height: 1024, device: 'Test GPU', timing: { count: 20, median: 0.4213, p90: 0.5, min: 0.39 },
			inputs: [{ name: 'src', width: 2048, height: 1024, png: png(64, 32, '#000000'), previewWidth: 64, previewHeight: 32 }, { name: 'mask', width: 64, height: 32, png: png(64, 32, '#ffffff'), previewWidth: 64, previewHeight: 32 }],
			outputs: [{ name: 'dst', width: 2048, height: 1024, png: png(64, 32, '#204060'), previewWidth: 64, previewHeight: 32 }, { name: 'debug', width: 2048, height: 1024, png: png(64, 32, '#ff0000'), previewWidth: 64, previewHeight: 32 }], linkedWith: ['Shift.metal'] });
		message({ type: 'status', text: '' });
		await tick();
		results.tabs = $$('.tab').map(tab => tab.textContent + (tab.classList.contains('selected') ? '*' : ''));
		results.outputPickers = $$('.which-output option').map(option => option.textContent);
		results.shows = $('img.image').src.slice(0, 22);
		results.timing = $('.timing').textContent;
		results.busyAfter = $('.status').classList.contains('busy');
		$('[data-mode="difference"]').click();
		await tick();
		await tick();
		const canvas = $('canvas.image');
		results.canvasHidden = canvas.hidden;
		const pixel = canvas.getContext('2d').getImageData(10, 10, 1, 1).data;
		results.diff = [...pixel];
		results.state = state;
		const rect = canvas.getBoundingClientRect();
		canvas.dispatchEvent(new MouseEvent('click', { clientX: rect.left + rect.width * 0.75, clientY: rect.top + rect.height * 0.5, bubbles: true }));
		results.probe = sent.at(-1);
		message({ type: 'probe', x: 1536, y: 512, values: [{ name: 'src', role: 'input', rgba: [0, 0, 0, 1] }, { name: 'dst', role: 'output', rgba: [0.12549, 0.25098, 0.376471, 1] }] });
		results.probeText = $$('.probe div').map(row => row.textContent);
		message({ type: 'error', message: 'k.metal:3:5: unknown type name', hint: 'An iOS-only feature?' });
		results.errorBox = [$('.error').hidden, $('.error .message').textContent, $('.error .hint').textContent];
	`);
	expect(results.busy).toBe(true);
	expect(results.tabs).toEqual(['Input', 'Output*', 'Difference']);
	expect(results.outputPickers).toEqual(['dst', 'debug']);
	expect(results.shows).toBe('data:image/png;base64,');
	expect(results.timing).toBe('GPU time on this Mac (Test GPU): median 0.421 ms · p90 0.5 ms · min 0.39 ms · 20 runs · 2048 × 1024Linked with Shift.metal');
	expect(results.busyAfter).toBe(false);
	expect(results.canvasHidden).toBe(false);
	// |#204060 - #000000| × 4, clamped.
	expect(results.diff).toEqual([128, 255, 255, 255]);
	expect(results.state).toMatchObject({ mode: 'difference', gain: 4 });
	expect(results.probe).toEqual({ type: 'probe', x: 1536, y: 512 });
	expect(results.probeText).toEqual(['Pixel 1536, 512', 'src (input)0  0  0  1', 'dst (output)0.1255  0.251  0.3765  1']);
	expect(results.errorBox).toEqual([false, 'k.metal:3:5: unknown type name', 'An iOS-only feature?']);
});
