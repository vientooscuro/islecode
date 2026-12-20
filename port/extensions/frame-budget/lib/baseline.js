'use strict';
// A baseline is the frame times of one run saved as JSON, so that a later run can be compared with it stage by stage.
const { compareSamples } = require('./stats');

const FORMAT = 'rscode.frameBudget.baseline';
const MAX_VALUES = 100000;
const MAX_STAGES = 256;
const MAX_NAME = 200;

/** The JSON of a baseline from the model's values. */
function makeBaseline({ name, values, budgetMs, totalStage, source, date = new Date() }) {
	return {
		format: FORMAT, version: 1, name, savedAt: date.toISOString(), budgetMs, totalStage: totalStage || undefined,
		source: source ? { label: source.label, device: source.device } : undefined,
		frames: values.total.length, total: values.total, stages: values.stages,
	};
}

const numbers = list => Array.isArray(list) && list.length <= MAX_VALUES && list.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0);

/** A baseline read from untrusted JSON text: the known fields of the right types, or an Error saying what is wrong. */
function parseBaseline(text) {
	let json;
	try {
		json = JSON.parse(text);
	} catch (error) {
		return new Error(`not JSON (${error.message})`);
	}
	if (json?.format !== FORMAT || json.version !== 1) return new Error('not a Frame Budget baseline');
	if (!numbers(json.total)) return new Error('"total" must be a list of frame times');
	if (!json.stages || typeof json.stages !== 'object' || Array.isArray(json.stages)) return new Error('"stages" must be an object');
	const entries = Object.entries(json.stages);
	if (entries.length > MAX_STAGES) return new Error('too many stages');
	const stages = Object.create(null);
	for (const [stage, list] of entries) {
		if (stage.length > MAX_NAME || !numbers(list)) return new Error(`stage "${stage.slice(0, MAX_NAME)}" must be a list of times`);
		stages[stage] = list;
	}
	const text200 = value => (typeof value === 'string' ? value.slice(0, MAX_NAME) : undefined);
	return {
		format: FORMAT, version: 1, name: text200(json.name) ?? 'Baseline', savedAt: text200(json.savedAt),
		budgetMs: typeof json.budgetMs === 'number' && Number.isFinite(json.budgetMs) ? json.budgetMs : undefined,
		totalStage: text200(json.totalStage), source: json.source && typeof json.source === 'object' ? { label: text200(json.source.label), device: text200(json.source.device) } : undefined,
		frames: json.total.length, total: json.total, stages,
	};
}

/** Each stage of either run and the frame time: the median change from the baseline, its interval, p and verdict. */
function compare(baseline, values) {
	const names = [...new Set([...Object.keys(values.stages), ...Object.keys(baseline.stages)])];
	const rows = names.map(name => ({ name, ...(compareSamples(baseline.stages[name] ?? [], values.stages[name] ?? []) ?? { missing: !values.stages[name] ? 'now' : 'baseline' }) }));
	return {
		baseline: { name: baseline.name, savedAt: baseline.savedAt, frames: baseline.frames, source: baseline.source },
		frames: values.total.length,
		total: { name: 'Frame', ...(compareSamples(baseline.total, values.total) ?? { missing: values.total.length ? 'baseline' : 'now' }) },
		stages: rows,
	};
}

module.exports = { makeBaseline, parseBaseline, compare, FORMAT };
