// The real page with its nonce scripts in an isolated headless browser, fed the messages the host sends.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { page } = require('../lib/page');
const { inspect } = require('../lib/inspect');
const { summarizePlan } = require('../lib/plan');
const { summarizeRuns } = require('../lib/stats');
const chrome = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const fixtures = join(import.meta.dir, 'fixtures');

function check(scenario: string) {
	const root = mkdtempSync(join(tmpdir(), 'coreml-page-'));
	try {
		const nonce = 'testCoreMLPage';
		const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
		const html = page({ nonce, cspSource: 'file:', formatUri: uri('format.js'), scriptUri: uri('inspector.js'), styleUri: uri('inspector.css') });
		const setup = `<script nonce="${nonce}">
			const sent = [];
			let pageState;
			const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m), getState: () => pageState, setState: s => { pageState = s; } });
			document.body.className = 'vscode-dark';
		</script>`;
		const run = `<script nonce="${nonce}">
			const message = data => window.dispatchEvent(new MessageEvent('message', { data }));
			const app = document.querySelector('#app');
			const text = selector => [...app.querySelectorAll(selector)].map(node => node.textContent.trim());
			const rows = (title) => {
				const section = [...app.querySelectorAll('section')].find(node => node.querySelector('h2')?.textContent === title);
				return section ? [...section.querySelectorAll('tbody tr')].map(row => [...row.children].map(cell => cell.textContent)) : null;
			};
			const results = {};
			(async () => {
				try { ${scenario} } catch (error) { results.error = String(error.stack || error); }
				document.body.textContent = JSON.stringify(results);
				document.title = 'done';
			})();
		</script>`;
		writeFileSync(join(root, 'index.html'), html.replace('<script nonce=', setup + '<script nonce=').replace('</body>', run + '</body>'));
		const result = spawnSync(chrome, ['--headless=new', '--disable-background-networking', '--no-first-run', '--disable-gpu', '--allow-file-access-from-files', `--user-data-dir=${root}/profile`, '--window-size=1000,800', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(join(root, 'index.html')).href], { encoding: 'utf8', timeout: 30000 });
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

const units = ['cpuOnly', 'cpuAndGPU', 'cpuAndNeuralEngine', 'all'];

test.skipIf(!existsSync(chrome))('a compiled model shows its facts, metadata, typed inputs with constraints, structure and files; no native work without Core ML', async () => {
	const report = await inspect(join(fixtures, 'Image.mlmodelc'));
	const results = check(`
		message({ type: 'report', report: ${JSON.stringify(report)}, native: { available: false, reason: 'Loading and measuring a model needs Core ML, which only macOS has.' }, iterations: 50, units: ${JSON.stringify(units)}, results: {} });
		results.ready = sent[0];
		results.title = text('h1');
		results.badges = text('.badge');
		results.facts = text('.facts')[0];
		results.metadata = rows('Metadata');
		results.inputs = rows('Inputs');
		results.outputs = rows('Outputs');
		results.disabled = [...app.querySelectorAll('button.load, button.plan, button.measure')].map(button => button.disabled);
		results.reason = text('.problem.info')[0];
		results.files = app.querySelector('.files summary').textContent;
		results.structure = text('section h3');
	`);
	expect(results.ready).toEqual({ type: 'ready' });
	expect(results.title).toEqual(['Image.mlmodelc']);
	expect(results.badges).toEqual(['Compiled Model', 'Neural Network']);
	expect(results.facts).toBe('Specification 4 (Core ML 3) · iOS 13.0+ · macOS 10.15+ · 3.1 KB on disk · Compiled · Compute precision Float16');
	expect(results.metadata).toEqual([['Description', 'ReLU'], ['Author', 'Tests'], ['Version', '1.0'], ['License', 'MIT'], ['origin', 'generated']]);
	expect(results.inputs).toEqual([['image', 'Image (RGB 8 × 8)', 'Pixel format 32BGRA', '']]);
	expect(results.outputs).toEqual([['y', 'MultiArray (Float32 3 × 8 × 8)', '', '']]);
	expect(results.disabled).toEqual([true, true, true]);
	expect(results.reason).toContain('only macOS');
	expect(results.files).toBe('Files: 8, 3.1 KB');
	expect(results.structure).toEqual(['Layer or Operation Types (from the compiled model)']);
}, 60000);

test.skipIf(!existsSync(chrome))('Measure Latency posts the chosen units and iterations, shows progress, then the Mac latency table; a plan draws its shares', () => {
	const report = { kind: 'mlmodel', root: '/m/A.mlmodel', name: 'A.mlmodel', compiled: false, size: 1000, files: [{ path: 'A.mlmodel', size: 1000 }], problems: [], loadable: true, specificationVersion: 6, type: { id: 'mlProgram', label: 'ML Program' }, description: { inputs: [{ name: 'x', type: { kind: 'multiArray', shape: [1, 3], dataType: 'Float16', shapeRange: [{ lower: 1, upper: 1 }, { lower: 1, upper: -1 }] } }], outputs: [], states: [], metadata: { userDefined: [] } }, details: { version: 1, functions: [{ name: 'main', opset: 'CoreML5', specializations: ['CoreML5'], operationTypes: [{ type: 'conv', count: 2 }], operations: 2 }] } };
	const measure = summarizeRuns({ iterations: 3, warmup: 3, runs: [{ computeUnits: 'cpuOnly', loadMs: 20, firstMs: 5, samples: [1, 2, 3], inputs: [{ name: 'x', kind: 'multiArray', shape: [1, 3] }] }, { computeUnits: 'all', error: 'Unable to load model.' }] });
	const plan = { computeUnits: 'all', ...summarizePlan({ structure: 'program', loadMs: 4, rows: [['conv', 'neuralEngine', ['cpu', 'neuralEngine'], 0.75, 'c', 'main'], ['gather', 'cpu', ['cpu'], 0.25, 'g', 'main'], ['const', 'cpu', ['cpu'], 0, 'w', 'main']] }) };
	const results = check(`
		message({ type: 'report', report: ${JSON.stringify(report)}, native: { available: true }, iterations: 7, units: ${JSON.stringify(units)}, results: {} });
		results.iterations = app.querySelector('input.iterations').value;
		results.inputs = rows('Inputs');
		app.querySelector('.unit input[value="cpuAndGPU"]').click();
		app.querySelector('button.measure').click();
		results.run = sent.at(-1);
		results.disabled = app.querySelector('button.load').disabled;
		const iterations = app.querySelector('input.iterations');
		message({ type: 'status', action: 'measure', text: 'Measuring cpuOnly: 2 of 3', running: true });
		results.status = text('.running .status')[0];
		results.sameInput = app.querySelector('input.iterations') === iterations;
		app.querySelector('button.cancel').click();
		results.cancel = sent.at(-1);
		message({ type: 'result', action: 'measure', result: ${JSON.stringify(measure)} });
		results.latency = rows('Latency on This Mac');
		results.warning = text('.warn-note')[0];
		results.enabled = !app.querySelector('button.load').disabled;
		message({ type: 'result', action: 'plan', result: ${JSON.stringify(plan)} });
		results.bars = [...app.querySelectorAll('.bar')].map(bar => bar.getAttribute('aria-label'));
		results.devices = rows('Compute Plan').slice(0, 3);
		results.blocked = text('section h3').find(item => item.startsWith('Cannot Run'));
		results.saved = pageState;
	`);
	expect(results.iterations).toBe('7');
	expect(results.inputs).toEqual([['x', 'MultiArray (Float16 1 × 3)', 'Shape range: 1 × 1…∞', '']]);
	expect(results.run).toEqual({ type: 'run', action: 'measure', options: { computeUnits: ['cpuOnly', 'cpuAndNeuralEngine', 'all'], iterations: 7 } });
	expect(results.disabled).toBe(true);
	expect(results.status).toBe('Measuring cpuOnly: 2 of 3');
	expect(results.sameInput).toBe(true);
	expect(results.cancel).toEqual({ type: 'cancel' });
	expect(results.latency).toEqual([['CPU Only', '20.0 ms', '5.00 ms', '2.00 ms', '3.00 ms', '1.00 ms – 3.00 ms', '3'], ['All', 'Unable to load model.', '', '', '', '', '']]);
	expect(results.warning).toContain('not on an iPhone');
	expect(results.enabled).toBe(true);
	expect(results.bars).toEqual(['Neural Engine 50%, CPU 50%', 'Neural Engine 75%, CPU 25%']);
	expect(results.devices).toEqual([['Neural Engine', '1', '50%', '75%'], ['GPU', '0', '0%', '0%'], ['CPU', '1', '50%', '25%']]);
	expect(results.blocked).toBe('Cannot Run on the Neural Engine: 1 (25% of the estimated cost)');
	expect(results.saved).toEqual({ planUnits: 'all', measureUnits: ['cpuOnly', 'cpuAndNeuralEngine', 'all'] });
}, 60000);
