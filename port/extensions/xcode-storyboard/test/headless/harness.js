'use strict';
// Builds a page that loads the real webview scripts with a stubbed acquireVsCodeApi, fed by the real session, so the editor can
// be rendered headless in a light and a dark theme. `node harness.js <document> <out dir> [dark|light]`.
const fs = require('node:fs');
const path = require('node:path');
const { createSession } = require('../../session');
const { inspect } = require('../../lib/inspect');

const THEMES = {
	dark: { '--vscode-foreground': '#cccccc', '--vscode-editor-background': '#1e1e1e', '--vscode-editorWidget-background': '#252526', '--vscode-panel-border': '#3c3c3c', '--vscode-list-hoverBackground': '#2a2d2e', '--vscode-list-inactiveSelectionBackground': '#37373d', '--vscode-list-activeSelectionBackground': '#04395e', '--vscode-list-activeSelectionForeground': '#ffffff', '--vscode-input-background': '#3c3c3c', '--vscode-input-foreground': '#cccccc', '--vscode-input-border': '#3c3c3c', '--vscode-button-background': '#0e639c', '--vscode-button-foreground': '#ffffff', '--vscode-button-secondaryBackground': '#3a3d41', '--vscode-button-secondaryForeground': '#ffffff', '--vscode-button-secondaryHoverBackground': '#45494e', '--vscode-focusBorder': '#007fd4', '--vscode-errorForeground': '#f48771', '--vscode-font-family': '-apple-system, BlinkMacSystemFont, sans-serif', '--vscode-font-size': '13px', '--vscode-editor-selectionBackground': '#264f78', '--vscode-descriptionForeground': '#9d9d9d' },
	light: { '--vscode-foreground': '#3b3b3b', '--vscode-editor-background': '#ffffff', '--vscode-editorWidget-background': '#f3f3f3', '--vscode-panel-border': '#e5e5e5', '--vscode-list-hoverBackground': '#f2f2f2', '--vscode-list-inactiveSelectionBackground': '#e4e6f1', '--vscode-list-activeSelectionBackground': '#0060c0', '--vscode-list-activeSelectionForeground': '#ffffff', '--vscode-input-background': '#ffffff', '--vscode-input-foreground': '#3b3b3b', '--vscode-input-border': '#cecece', '--vscode-button-background': '#005fb8', '--vscode-button-foreground': '#ffffff', '--vscode-button-secondaryBackground': '#e5e5e5', '--vscode-button-secondaryForeground': '#3b3b3b', '--vscode-button-secondaryHoverBackground': '#cccccc', '--vscode-focusBorder': '#005fb8', '--vscode-errorForeground': '#f85149', '--vscode-font-family': '-apple-system, BlinkMacSystemFont, sans-serif', '--vscode-font-size': '13px', '--vscode-editor-selectionBackground': '#add6ff', '--vscode-descriptionForeground': '#717171' },
};

function build(documentPath, outDir, theme = 'dark', options = {}) {
	const text = fs.readFileSync(documentPath, 'utf8');
	const posted = [];
	const session = createSession({ getText: () => text, getVersion: () => 1, post: message => posted.push(message), applyEdits: async () => true, showError: () => {}, openText: () => {}, reveal: () => {} });
	return session.onMessage({ type: 'ready' }).then(() => {
		const doc = session.doc;
		const inspectors = {};
		const links = {};
		if (doc) {
			for (const id of doc.objects.keys()) {
				inspectors[id] = inspect(doc, id, undefined, undefined, options.bar ?? {});
				if (options.link || options.constraint) links[id] = inspect(doc, id, options.link, options.constraint);
			}
		}
		fs.mkdirSync(outDir, { recursive: true });
		const webview = path.resolve(__dirname, '../../webview');
		const vars = Object.entries(THEMES[theme]).map(([key, value]) => `${key}:${value}`).join(';');
		const data = `window.__SB = ${JSON.stringify({ messages: posted, inspectors, links, pick: options.pick, tab: options.tab, zoom: options.zoom, bench: options.bench })};`;
		fs.writeFileSync(path.join(outDir, 'data.js'), data);
		const stub = `
const sent = [];
window.__sent = sent;
window.acquireVsCodeApi = () => ({ postMessage(message) {
	sent.push(message);
	const reply = m => window.dispatchEvent(new MessageEvent('message', { data: m }));
	if (message.type === 'ready') for (const m of window.__SB.messages) setTimeout(() => reply(JSON.parse(JSON.stringify(m))), 0);
	if (message.type === 'select') setTimeout(() => reply({ type: 'inspect', id: message.id, data: ((message.connection || message.constraint) && window.__SB.links[message.id]) || window.__SB.inspectors[message.id] || null }), 0);
}, getState() {}, setState() {} });
window.addEventListener('load', () => setTimeout(() => {
	const { pick, tab } = window.__SB;
	if (pick) {
		const filter = document.getElementById('outline-filter');
		filter.value = pick; filter.dispatchEvent(new Event('input'));
		setTimeout(() => { [...document.querySelectorAll('.row .name')].find(n => n.textContent.includes(pick))?.click(); filter.value = ''; filter.dispatchEvent(new Event('input')); }, 60);
	}
	if (tab) setTimeout(() => document.getElementById('tab-' + tab)?.click(), 200);
	if (window.__SB.bench) setTimeout(async () => {
		const root = document.querySelector('.cv-root');
		const t0 = performance.now();
		const times = [];
		let last = performance.now();
		for (let i = 0; i < 240; i++) {
			root.dispatchEvent(new WheelEvent('wheel', { deltaX: i < 120 ? -30 : 30, deltaY: 6, cancelable: true }));
			await new Promise(r => requestAnimationFrame(r));
			const now = performance.now(); times.push(now - last); last = now;
		}
		times.sort((a, b) => a - b);
		document.title = JSON.stringify({ frames: times.length, p50: +times[Math.floor(times.length * .5)].toFixed(1), p95: +times[Math.floor(times.length * .95)].toFixed(1), max: +times.at(-1).toFixed(1), domNodes: document.querySelectorAll('*').length, built: document.querySelectorAll('.cv-screen > *').length, ms: +(performance.now() - t0).toFixed(0), scenes: document.querySelectorAll('.cv-scene').length, outlineRows: document.querySelectorAll('#tree .row:not([hidden])').length });
	}, 700);
	else setTimeout(() => document.title = 'ready', 350);
}, 150));`;
		fs.writeFileSync(path.join(outDir, 'stub.js'), stub);
		fs.writeFileSync(path.join(outDir, 'index.html'), `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="style-src file: 'nonce-test'"><style nonce="test">:root{${vars}}</style><link rel="stylesheet" href="file://${webview}/storyboard.css"><title>harness</title></head><body class="vscode-${theme}"><script src="data.js"></script><script src="stub.js"></script>${(options.scripts ?? ['layout.js', 'guides.js', 'library.js', 'controls.js', 'runtime.js', 'connections.js', 'constraints.js', 'main-menu.js', 'canvas.js', 'storyboard.js']).map(file => `<script src="file://${webview}/${file}"></script>`).join('')}</body></html>`);
		return path.join(outDir, 'index.html');
	});
}

module.exports = { build };

if (require.main === module) {
	const [documentPath, outDir, theme, pick, tab] = process.argv.slice(2);
	build(documentPath, outDir, theme, { pick, tab }).then(file => console.log(file));
}
