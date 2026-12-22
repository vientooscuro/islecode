'use strict';
// The real page fed by the real session, for a headless browser: `node harness.js <form> <out dir> [dark|light] [select]`.
const fs = require('node:fs');
const path = require('node:path');
const { createSession } = require('../../session');

const THEMES = {
	dark: { foreground: '#cccccc', 'editor-background': '#1e1e1e', 'descriptionForeground': '#9d9d9d', 'input-background': '#3c3c3c', 'input-foreground': '#cccccc', 'input-border': '#3c3c3c', 'button-background': '#0e639c', 'button-foreground': '#ffffff', focusBorder: '#007fd4', 'textLink-foreground': '#4daafc', errorForeground: '#f48771', 'font-family': '-apple-system, sans-serif', 'font-size': '13px' },
	light: { foreground: '#3b3b3b', 'editor-background': '#ffffff', 'descriptionForeground': '#717171', 'input-background': '#ffffff', 'input-foreground': '#3b3b3b', 'input-border': '#cecece', 'button-background': '#005fb8', 'button-foreground': '#ffffff', focusBorder: '#005fb8', 'textLink-foreground': '#005fb8', errorForeground: '#c72e0f', 'font-family': '-apple-system, sans-serif', 'font-size': '13px' },
};

async function build(file, outDir, theme = 'light', { select = [], script = '' } = {}) {
	const text = fs.readFileSync(file, 'utf8'), posted = [];
	const session = createSession({ path: file, getText: () => text, getVersion: () => 1, post: message => posted.push(structuredClone(message)), apply: async () => true, loadCode: async () => [], loadBases: async () => new Map(), standIns: () => ({}), setStandIn() {}, openCode() {}, openText() {}, showInfo: message => console.error(message) });
	await session.onMessage({ type: 'ready' });
	if (select.length) await session.onMessage({ type: 'select', ids: select });
	await new Promise(done => setTimeout(done, 5));
	const inspected = posted.findLast(message => message.type === 'inspect');
	const messages = [...posted.filter(message => message.type !== 'inspect').map(message => select.length && message.type === 'form' ? { ...message, selected: select } : message), inspected];
	fs.mkdirSync(outDir, { recursive: true });
	const style = Object.entries(THEMES[theme]).map(([key, value]) => `--vscode-${key}:${value}`).join(';');
	const page = name => `file://${path.resolve(__dirname, '../../webview', name)}`;
	fs.writeFileSync(path.join(outDir, 'page.html'), `<!DOCTYPE html><html style="${style.replaceAll('"', '')}"><head><meta charset="utf-8"><link rel="stylesheet" href="${page('designer.css')}"></head><body class="vscode-${theme}" data-mac="true"><script>
const messages = ${JSON.stringify(messages).replaceAll('<', '\\u003c')};
window.sent = [];
window.acquireVsCodeApi = () => ({ getState() {}, setState() {}, postMessage(message) { window.sent.push(message); if (message.type === 'ready') for (const item of messages) setTimeout(() => window.dispatchEvent(new MessageEvent('message', { data: item })), 0); } });
</script>${['draw.js', 'inspector.js', 'designer.js'].map(name => `<script src="${page(name)}"></script>`).join('')}<script>${script}</script></body></html>`);
	return path.join(outDir, 'page.html');
}
module.exports = { build };
if (require.main === module) build(process.argv[2], process.argv[3], process.argv[4], { select: process.argv[5] ? process.argv[5].split(',') : [] });
