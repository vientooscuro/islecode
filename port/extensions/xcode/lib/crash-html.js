'use strict';
const { escapeHtml } = require('./webview-page');
const { findLinks } = require('./crash');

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

function fields(label, entries) {
	return `<section><h2>${label}</h2><dl>${entries.map(([key, value]) =>
		`<dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value === '' ? 'Unknown' : value)}</dd>`).join('')}</dl></section>`;
}

function stackRow({ index, name, address, where, source }) {
	const location = source ? body(source, findLinks(source)) : '';
	return `<tr><td>${index}</td><td>${escapeHtml(name)}</td><td>${escapeHtml(address)}</td><td>${escapeHtml(where)}<span>${location}</span></td></tr>`;
}

function threadStack({ index, name, queue, crashed, frames }, open) {
	const label = [name, queue].filter(Boolean).map(escapeHtml).join(' · ');
	return `<details${crashed ? ' class="crashed"' : ''}${open ? ' open' : ''}>
<summary><strong>Thread ${index}</strong>${crashed ? '<b>Crashed</b>' : ''}<span>${label}</span><small>${frames.length} ${frames.length === 1 ? 'Frame' : 'Frames'}</small></summary>
${frames.length ? `<div class="stack" tabindex="0" role="region" aria-label="Thread ${index} Frames"><table>
<thead><tr><th>#</th><th>Image</th><th>Address</th><th>Symbol</th></tr></thead>
<tbody>${frames.map(stackRow).join('')}</tbody></table></div>` : '<p class="muted">No stack frames recorded.</p>'}
</details>`;
}

function reportView({ identity, cause, threads, binaries }) {
	const hasCrash = threads.some(thread => thread.crashed);
	return `<div class="overview">${fields('Exception', cause)}${fields('Process Information', identity)}</div>
<h2>Threads <span>${threads.length}</span></h2>
${threads.map(thread => threadStack(thread, thread.crashed || (!hasCrash && !thread.index))).join('') || '<p class="muted">No threads recorded.</p>'}
<details><summary><strong>Binary Images</strong><small>${binaries.length}</small></summary><pre tabindex="0">${escapeHtml(binaries.join('\n'))}</pre></details>`;
}

function page({ nonce, style = '', report, text = '', links = [], status = '', invalid = false, busy = false }) {
	const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`;
	const disabled = invalid || busy ? ' disabled' : '';
	return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Crash Report</title><style nonce="${nonce}">${style}</style></head>
<body><main>
<header><div><div class="eyebrow">Crash Report</div><h1>${escapeHtml(report?.name || 'Unknown Process')}</h1></div>
<div class="actions"><button data-action="symbolicate"${disabled}>Symbolicate</button><button class="secondary" data-action="chooseDsym"${disabled}>Choose dSYM...</button><button class="quiet" data-action="openText">Open as Text</button></div>
<div role="status">${escapeHtml(status)}</div></header>
${report ? reportView(report) : `<pre>${body(text, links)}</pre>`}
</main><script nonce="${nonce}">${SCRIPT}</script></body></html>
`;
}

module.exports = { page, escapeHtml };
