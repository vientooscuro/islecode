'use strict';
// The Markdown summary of a folder comparison, for a test report: the thresholds, the counts, a table of every pair,
// the worst pairs with their reasons and the files without a pair.
const { formatLevel, formatPsnr, formatSsim, formatShare, worstPairs } = require('../webview/core');

const RESULT = { pass: 'Pass', fail: 'Fail', error: 'Error', pending: 'Not Measured' };

/** Text for a Markdown table cell: no pipe, no line break, no HTML tag (a `<` before a letter is escaped; `< 40` stays). */
function cell(text) {
	return String(text ?? '').replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/<(?=[A-Za-z/!?])/g, '&lt;');
}

const code = text => '`' + String(text).replace(/`/g, "'").replace(/[\r\n]+/g, ' ') + '`';

function thresholdsLine(t) {
	const parts = [];
	if (t.minPsnr !== null) parts.push(`PSNR ≥ ${t.minPsnr} dB`);
	if (t.minSsim !== null) parts.push(`SSIM ≥ ${t.minSsim}`);
	if (t.maxDifferentPixels !== null) parts.push(`different pixels ≤ ${t.maxDifferentPixels}%`);
	if (t.maxAbsDifference !== null) parts.push(`max difference ≤ ${t.maxAbsDifference}`);
	if (t.maxMeanAbsDifference !== null) parts.push(`mean difference ≤ ${t.maxMeanAbsDifference}`);
	if (t.maxFlicker !== null) parts.push(`flicker ≤ ${t.maxFlicker}`);
	return `${parts.join(', ') || 'none'} (a pixel differs when a channel is more than ${t.pixelThreshold} levels apart)`;
}

/**
 * `rows` are the folder's pairs: { index, name, kind, result, verdict }. `labelA` and `labelB` name the folders.
 */
function summaryMarkdown({ labelA, labelB, rows, onlyA = [], onlyB = [], thresholds, date = new Date(), worstCount = 10 }) {
	const count = status => rows.filter(row => (row.verdict?.status ?? 'pending') === status).length;
	const lines = [
		'# Render Compare Summary',
		'',
		`- A: ${code(labelA)}`,
		`- B: ${code(labelB)}`,
		`- Date: ${date.toISOString().replace(/\.\d+Z$/, 'Z')}`,
		`- Thresholds: ${thresholdsLine(thresholds)}`,
		`- Pairs: ${rows.length}, passed ${count('pass')}, failed ${count('fail')}, errors ${count('error')}, not measured ${count('pending')}; only in A ${onlyA.length}, only in B ${onlyB.length}`,
		'',
		'Values are in 8-bit levels (0 to 255). PSNR is over R, G and B, SSIM over the luma; a video row shows its worst frame.',
		'',
		'| Pair | Result | Max | Mean | PSNR (dB) | SSIM | Different | Flicker | Notes |',
		'|---|---|--:|--:|--:|--:|--:|--:|---|',
	];
	for (const row of rows) {
		const result = row.result;
		const measured = result && !result.error && !result.sizeMismatch;
		lines.push(`| ${cell(row.name)} | ${RESULT[row.verdict?.status ?? 'pending']} | ${measured ? formatLevel(result.maxAbs) : '—'} | ${measured ? formatLevel(result.meanAbs) : '—'} | ${measured ? formatPsnr(result) : '—'} | ${measured ? formatSsim(result.ssim) : '—'} | ${measured ? formatShare(result.overShare) : '—'} | ${measured && row.kind === 'video' ? formatLevel(result.flicker) : '—'} | ${cell((row.verdict?.reasons ?? []).join('; '))} |`);
	}
	const worst = worstPairs(rows, worstCount).filter(row => row.verdict?.status !== 'pass' || !row.result.identical);
	if (worst.length) {
		lines.push('', '## Worst Pairs', '');
		worst.forEach((row, i) => {
			const result = row.result;
			const facts = result.error ? [result.error] : result.sizeMismatch ? row.verdict.reasons
				: [`SSIM ${formatSsim(result.ssim)}`, `PSNR ${formatPsnr(result)} dB`, `max ${formatLevel(result.maxAbs)}`, `${formatShare(result.overShare)} different`];
			if (row.kind === 'video' && result.worst?.length) facts.push(`worst frames ${result.worst.slice(0, 5).join(', ')}`);
			lines.push(`${i + 1}. ${code(row.name)}: ${RESULT[row.verdict?.status ?? 'pending']}, ${facts.join(', ')}${row.verdict?.status === 'fail' ? ` (${row.verdict.reasons.join('; ')})` : ''}`);
		});
	}
	if (onlyA.length || onlyB.length) {
		lines.push('', '## Unmatched', '');
		for (const file of onlyA) lines.push(`- Only in A: ${code(file)}`);
		for (const file of onlyB) lines.push(`- Only in B: ${code(file)}`);
	}
	return lines.join('\n') + '\n';
}

module.exports = { summaryMarkdown, cell };
