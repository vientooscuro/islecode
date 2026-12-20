// The editor's page in a real browser (headless Chrome), with acquireVsCodeApi stubbed: the messages a session posts are
// replayed into the page, a scenario script may click and type, and what the page sent comes back as text.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const haveChrome = existsSync(CHROME);
const webview = resolve(import.meta.dir, '../../webview');
export const scratch = resolve(import.meta.dir, '../../../../../native/target/scratch');

const THEMES: Record<string, Record<string, string>> = {
	dark: { 'foreground': '#cccccc', 'editor-background': '#1f1f1f', 'input-background': '#313131', 'input-foreground': '#cccccc', 'input-border': '#3c3c3c', 'button-background': '#0078d4', 'button-foreground': '#ffffff', 'button-hoverBackground': '#026ec1', 'button-secondaryBackground': '#313131', 'button-secondaryForeground': '#cccccc', 'button-secondaryHoverBackground': '#3c3c3c', 'focusBorder': '#0078d4', 'panel-border': '#2b2b2b', 'list-hoverBackground': '#2a2d2e', 'list-inactiveSelectionBackground': '#37373d', 'list-activeSelectionBackground': '#04395e', 'list-activeSelectionForeground': '#ffffff', 'descriptionForeground': '#9d9d9d', 'editorWidget-background': '#202020', 'editorWidget-border': '#454545', 'sideBarSectionHeader-background': '#2b2b2b', 'textLink-foreground': '#4daafc', 'editorError-foreground': '#f85149', 'editorWarning-foreground': '#cca700', 'badge-background': '#616161', 'badge-foreground': '#ffffff', 'toolbar-hoverBackground': '#383a3d', 'inputValidation-errorBorder': '#be1100', 'inputValidation-errorBackground': '#5a1d1d', 'editor-inactiveSelectionBackground': '#3a3d41' },
	light: { 'foreground': '#3b3b3b', 'editor-background': '#ffffff', 'input-background': '#ffffff', 'input-foreground': '#3b3b3b', 'input-border': '#cecece', 'button-background': '#005fb8', 'button-foreground': '#ffffff', 'button-hoverBackground': '#0258a8', 'button-secondaryBackground': '#e5e5e5', 'button-secondaryForeground': '#3b3b3b', 'button-secondaryHoverBackground': '#cccccc', 'focusBorder': '#005fb8', 'panel-border': '#e5e5e5', 'list-hoverBackground': '#f2f2f2', 'list-inactiveSelectionBackground': '#e4e6f1', 'list-activeSelectionBackground': '#0060c0', 'list-activeSelectionForeground': '#ffffff', 'descriptionForeground': '#717171', 'editorWidget-background': '#f8f8f8', 'editorWidget-border': '#c8c8c8', 'sideBarSectionHeader-background': '#f3f3f3', 'textLink-foreground': '#005fb8', 'editorError-foreground': '#e51400', 'editorWarning-foreground': '#bf8803', 'badge-background': '#cccccc', 'badge-foreground': '#3b3b3b', 'toolbar-hoverBackground': '#dcdcdc', 'inputValidation-errorBorder': '#be1100', 'inputValidation-errorBackground': '#f2dede', 'editor-inactiveSelectionBackground': '#e5ebf1' },
};

export function pageHtml({ messages, theme, scenario = '', state }: { messages: unknown[]; theme: 'dark' | 'light'; scenario?: string; state?: unknown }): string {
	const vars = Object.entries(THEMES[theme]).map(([key, value]) => `--vscode-${key}:${value}`).join(';');
	const scripts = ['common.js', 'table.js', 'graph.js', 'main.js'].map(file => `<script src="file://${join(webview, file)}"></script>`).join('\n');
	return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="style-src file: 'nonce-test'"><link rel="stylesheet" href="file://${join(webview, 'editor.css')}">
<style nonce="test">html{${vars};--vscode-font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;--vscode-font-size:13px;color-scheme:${theme}}</style>
<script>
// Headless Chrome in virtual time delivers no animation frames: a timer stands in for them.
window.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 16);
window.__sent = [];
window.__errors = [];
window.addEventListener('error', e => window.__errors.push(e.message + ' @' + (e.filename||'').split('/').pop() + ':' + e.lineno));
let saved = ${JSON.stringify(state ?? null)};
window.acquireVsCodeApi = () => ({ postMessage: m => window.__sent.push(JSON.parse(JSON.stringify(m))), getState: () => saved, setState: s => { saved = s; } });
</script></head><body>
${scripts}
<script>
const messages = ${JSON.stringify(messages)};
const send = m => window.dispatchEvent(new MessageEvent('message', { data: m }));
window.__replay = () => messages.forEach(send);
window.__replay();
window.__result = [];
const settle = () => new Promise(r => setTimeout(r, 200));
const finish = () => {
  if (document.getElementById('result')) return;
  const pre = document.createElement('pre'); pre.id = 'result'; pre.textContent = JSON.stringify({ result: window.__result, sent: window.__sent.filter(m => m.type !== 'ready'), errors: window.__errors });
  document.title = 'done'; document.documentElement.append(pre);
};
setTimeout(() => { window.__result.push('TIMEOUT'); finish(); }, 3000);
(async () => {
  try { await settle(); ${scenario}
  } catch (e) { window.__result.push('ERROR ' + e.message + ' ' + (e.stack||'').split('\\n')[1]); }
  finish();
})();
</script></body></html>`;
}

function chrome(args: string[]) {
	return spawnSync(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files', '--hide-scrollbars', '--virtual-time-budget=4000', ...args], { encoding: 'utf8', timeout: 60000 });
}

export function screenshot(html: string, name: string, size = '1400,860'): string {
	mkdirSync(scratch, { recursive: true });
	const file = join(scratch, `${name}.html`);
	const png = join(scratch, `${name}.png`);
	writeFileSync(file, html);
	chrome([`--window-size=${size}`, `--screenshot=${png}`, `file://${file}`]);
	return png;
}

/** Run the page and return what the scenario recorded and the messages the page sent. */
export function runScenario(html: string, name: string): { result: string[]; sent: any[]; errors: string[] } {
	mkdirSync(scratch, { recursive: true });
	const file = join(scratch, `${name}.html`);
	writeFileSync(file, html);
	const run = chrome(['--window-size=1400,860', '--dump-dom', `file://${file}`]);
	const found = /<pre id="result">([\s\S]*?)<\/pre>/.exec(run.stdout);
	if (!found) throw new Error(`the page did not finish: ${run.stderr.slice(0, 500)}`);
	const text = found[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
	return JSON.parse(text);
}
