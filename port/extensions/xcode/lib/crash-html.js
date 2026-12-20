'use strict';
// The page of the crash report editor: the report text with its file:line links, and a toolbar. Pure strings; the
// script only posts messages back, it never builds markup from the report.

const escapeHtml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function body(text, links) {
	const byLine = new Map();
	links.forEach(link => byLine.set(link.line, link));
	return text
		.split('\n')
		.map((line, index) => {
			const link = byLine.get(index);
			if (!link) {
				return escapeHtml(line);
			}
			const label = `${link.file}:${link.fileLine}`;
			return `${escapeHtml(line.slice(0, link.start))}<a href="#" data-file="${escapeHtml(link.file)}" data-line="${link.fileLine}">${escapeHtml(label)}</a>${escapeHtml(line.slice(link.end))}`;
		})
		.join('\n');
}

const SCRIPT = `const vscode = acquireVsCodeApi();
document.addEventListener('click', event => {
	const target = event.target.closest('[data-action], a[data-file]');
	if (!target) return;
	event.preventDefault();
	if (target.dataset.action) vscode.postMessage({ type: target.dataset.action });
	else vscode.postMessage({ type: 'open', file: target.dataset.file, line: Number(target.dataset.line) });
});`;

const STYLE = `body { font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 13px); padding: 0 12px 12px; }
.bar { position: sticky; top: 0; padding: 8px 0; background: var(--vscode-editor-background); display: flex; gap: 8px; align-items: center; }
button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: 0; padding: 4px 10px; cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
.status { color: var(--vscode-descriptionForeground); }
pre { margin: 0; white-space: pre; tab-size: 4; }
a { color: var(--vscode-textLink-foreground); }`;

function page({ nonce, cspSource, text, links, status }) {
	const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src ${cspSource}`;
	return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Crash Report</title><style nonce="${nonce}">${STYLE}</style></head>
<body><div class="bar"><button data-action="symbolicate">Symbolicate</button><button data-action="chooseDsym">Choose dSYM...</button><button data-action="openText">Open as Text</button><span class="status">${escapeHtml(status)}</span></div>
<pre>${body(text, links)}</pre><script nonce="${nonce}">${SCRIPT}</script></body></html>
`;
}

module.exports = { page, escapeHtml };
