'use strict';
// The Markdown report of a run: where it came from, the frame time against the budget, the table of stages and, when a
// baseline was compared, the change of each stage.

const ms = value => (value === undefined || value === null || !Number.isFinite(value) ? '–' : value.toFixed(2));
const percent = value => (value === undefined || !Number.isFinite(value) ? '–' : `${(value * 100).toFixed(1)}%`);
const signed = (value, digits = 2) => (value === undefined || !Number.isFinite(value) ? '–' : `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(digits)}`);
/** Text of a table cell: a pipe or a line break would end it. */
const cell = text => String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
const pValue = p => (p === undefined ? '–' : p < 0.001 ? '< 0.001' : p.toFixed(3));
const HINTS = { faster: 'Faster', slower: 'Slower', unclear: 'No Clear Change' };

function stageTable(stats) {
	const lines = ['| Stage | p50 ms | p90 ms | p99 ms | Max ms | Mean ms | Share of Budget |', '|---|---:|---:|---:|---:|---:|---:|'];
	for (const stage of stats.stages) lines.push(`| ${cell(stage.name)} | ${ms(stage.p50)} | ${ms(stage.p90)} | ${ms(stage.p99)} | ${ms(stage.max)} | ${ms(stage.mean)} | ${percent(stage.share)} |`);
	const total = stats.total;
	lines.push(`| **${stats.totalStage ? cell(stats.totalStage) : 'Frame'}** | **${ms(total.p50)}** | **${ms(total.p90)}** | **${ms(total.p99)}** | **${ms(total.max)}** | **${ms(total.mean)}** | **${percent(total.share)}** |`);
	return lines;
}

function comparisonTable(comparison) {
	const { baseline } = comparison;
	const lines = [
		`## Compared with ${cell(baseline.name)}`, '',
		`Baseline: ${baseline.frames} frames${baseline.savedAt ? `, saved ${baseline.savedAt}` : ''}${baseline.source?.device ? `, ${cell(baseline.source.device)}` : ''}. This run: ${comparison.frames} frames.`, '',
		'| Stage | Baseline p50 ms | Now p50 ms | Change ms | Change | 95% Interval ms | p | Hint |', '|---|---:|---:|---:|---:|---|---:|---|',
	];
	const row = (item, bold) => {
		const name = bold ? `**${cell(item.name)}**` : cell(item.name);
		if (item.missing) return `| ${name} | ${item.missing === 'baseline' ? '–' : ''} | ${item.missing === 'now' ? '–' : ''} | | | | | Only in ${item.missing === 'now' ? 'the baseline' : 'this run'} |`;
		return `| ${name} | ${ms(item.before)} | ${ms(item.after)} | ${signed(item.delta)} | ${item.percent === undefined ? '–' : `${signed(item.percent, 1)}%`} | ${signed(item.ci.low)} … ${signed(item.ci.high)} | ${pValue(item.p)} | ${HINTS[item.verdict]} |`;
	};
	for (const item of comparison.stages) lines.push(row(item, false));
	lines.push(row(comparison.total, true));
	lines.push('', 'Change is the median of this run minus the median of the baseline. The interval is a percentile bootstrap (1000 resamples) of that difference; p is the two-sided Mann-Whitney U test. A hint says Faster or Slower only when p < 0.05 and the interval leaves out 0. Frame times follow each other, so treat p as a hint, and compare runs of the same scene, device and thermal state.');
	return lines;
}

/** The report as Markdown. `date` and `source` describe the run; `stats` is the model's. */
function report({ stats, source, comparison, date = new Date() }) {
	const fps = stats.budgetMs > 0 ? 1000 / stats.budgetMs : undefined;
	const overShare = stats.frames ? stats.over / stats.frames : undefined;
	const verdict = stats.verdict.pass === undefined ? 'No frames'
		: `**${stats.verdict.text}**: the p90 frame time is ${ms(stats.total.p90)} ms, ${stats.verdict.pass ? 'at or under' : 'over'} the budget of ${ms(stats.budgetMs)} ms`;
	const lines = [
		'# Frame Budget Report', '',
		`- Date: ${date.toISOString()}`,
		`- Device: ${source?.device ? cell(source.device) : 'Unknown'}`,
		`- Source: ${source?.label ? cell(source.label) : 'Unknown'}`,
		`- Budget: ${ms(stats.budgetMs)} ms per frame${fps ? ` (${fps.toFixed(1)} fps)` : ''}`,
		`- Frames: ${stats.frames} in the window, ${stats.sessionFrames} since the last Clear, from ${stats.samples} samples`,
		`- Frame rate: ${stats.fps === undefined ? '–' : `${stats.fps.toFixed(1)} fps`}`,
		`- Over budget: ${stats.over} of ${stats.frames} frames (${percent(overShare)})`,
		`- Verdict: ${verdict}`,
		'',
		...stageTable(stats),
		'',
		'Percentiles are nearest-rank over the frames in the window. Share of Budget is the mean time of the stage per frame divided by the budget.',
	];
	if (comparison) lines.push('', ...comparisonTable(comparison));
	return lines.join('\n') + '\n';
}

module.exports = { report, cell };
