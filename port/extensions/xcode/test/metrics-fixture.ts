// Feed the real nonce-protected page controlled measurements in an isolated headless browser.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { page } = require('../lib/webview-page');

export function metricsFixture({ view = 'detail', metric = 'cpu', dark = true, scenario = '' } = {}) {
	const nonce = 'testMetricsPage';
	const uri = (file: string) => pathToFileURL(join(import.meta.dir, '../webview', file)).href;
	const html = page({ nonce, cspSource: 'file:', scriptUri: uri('metrics.js'), styleUri: uri('metrics.css'), title: 'Metrics' });
	const setup = `
	const sent = [];
	const acquireVsCodeApi = () => ({ postMessage: m => sent.push(m) });
	document.body.className = 'vscode-${dark ? 'dark' : 'light'}';
	const samples = Array.from({ length: 61 }, (_, i) => ({
		time: new Date(2026, 0, 1, 11, 17, i).getTime(), cpuPercent: 40 + 15 * Math.sin(i * .6) + (i % 9 === 0 ? 59 : 0),
		logicalCores: 8, systemCpuPercent: 35, footprintBytes: 650000000 + 8000000*i, totalMemoryBytes: 16000000000,
		freeMemoryBytes: 4000000000, otherMemoryBytes: 11350000000 - 8000000*i,
		powerMilliwatts: 76 + 17 * Math.sin(i) + (i % 8 === 0 ? 26 : 0), wakeupsPerSec: 12 + i%9,
		idleWakeupsPerSec: i % 7, appNap: Number(i % 12 === 0), idlePrevention: Number(i % 7 === 0),
		diskReadBps: 40000 + 20000 * (i % 7), diskWriteBps: 175000 - 15000 * (i % 11),
		networkInBps: 2600000 + 2000000*Math.sin(i/3), networkOutBps: 600000 + 450000*Math.cos(i/3),
	}));
	for (const item of samples) item.relativeImpact = item.cpuPercent + .05 * item.idleWakeupsPerSec;
	const initial = { type:'state', view:'${view}', selected:1, sessions:[{ id:1, name:'Example', pid:42, platform:'macCatalyst' }], open:true, metric:'${metric}', samples, status:'live' };
	const message = data => window.dispatchEvent(new MessageEvent('message', {data}));
	`;
	return html.replace('<script nonce=', `<script nonce="${nonce}">${setup}</script><script nonce=`)
		.replace('</body>', `<script nonce="${nonce}">message(initial);\n${scenario}</script></body>`);
}
