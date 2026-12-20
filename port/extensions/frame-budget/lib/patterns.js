'use strict';
// `rscode.frameBudget.patterns`: the lines of app output that carry stage times, as regular expressions with named
// groups. A pattern names one stage per line (groups `stage` and `ms`) or several (`stages`: the names of groups that
// each hold one stage's time); an optional `frame` group ties the samples of one frame together.

const MATCH_LIMIT = 4096;
const UNITS = { ms: 1, us: 0.001, µs: 0.001, s: 1000, ns: 0.000001 };
const GROUP = /^[A-Za-z_$][\w$]*$/;

const hasGroup = (source, name) => source.includes(`(?<${name}>`);

/** { patterns, errors }: the compiled entries, and a message for each one that does not compile or lacks its groups. */
function compilePatterns(entries) {
	const patterns = [];
	const errors = [];
	(Array.isArray(entries) ? entries : []).forEach((entry, index) => {
		const label = entry && typeof entry.label === 'string' && entry.label ? entry.label : `Pattern ${index + 1}`;
		if (!entry || typeof entry.pattern !== 'string' || !entry.pattern) {
			errors.push(`${label}: "pattern" must be a non-empty string.`);
			return;
		}
		const flags = typeof entry.flags === 'string' ? entry.flags.replace(/[gy]/g, '') : '';
		let regex;
		try {
			regex = new RegExp(entry.pattern, flags);
		} catch (error) {
			errors.push(`${label}: ${error.message}`);
			return;
		}
		const unit = entry.unit === undefined ? 'ms' : entry.unit;
		if (!(unit in UNITS)) {
			errors.push(`${label}: "unit" must be one of ${Object.keys(UNITS).join(', ')}.`);
			return;
		}
		let stages;
		if (entry.stages !== undefined) {
			if (!Array.isArray(entry.stages) || !entry.stages.length || !entry.stages.every(name => typeof name === 'string' && GROUP.test(name))) {
				errors.push(`${label}: "stages" must list the names of named groups, such as ["detector", "inference"].`);
				return;
			}
			const missing = entry.stages.filter(name => !hasGroup(entry.pattern, name));
			if (missing.length) {
				errors.push(`${label}: the pattern has no named group ${missing.map(name => `"${name}"`).join(', ')}.`);
				return;
			}
			stages = [...new Set(entry.stages)];
		} else if (!hasGroup(entry.pattern, 'stage') || !hasGroup(entry.pattern, 'ms')) {
			errors.push(`${label}: the pattern needs the named groups "stage" and "ms", or a "stages" list.`);
			return;
		}
		let frame;
		if (entry.frame !== undefined) {
			if (typeof entry.frame !== 'string' || !GROUP.test(entry.frame) || !hasGroup(entry.pattern, entry.frame)) {
				errors.push(`${label}: "frame" must name a group of the pattern.`);
				return;
			}
			frame = entry.frame;
		} else if (hasGroup(entry.pattern, 'frame')) {
			frame = 'frame';
		}
		patterns.push({ regex, label, stages, frame, scale: UNITS[unit] });
	});
	return { patterns, errors };
}

const toMs = (text, scale) => {
	if (text === undefined) return undefined;
	const value = Number(text.trim().replace(',', '.')) * scale;
	return Number.isFinite(value) && value >= 0 ? value : undefined;
};

/**
 * The samples of one line, [{ stage, ms, frame? }], from the first pattern that matches it and yields a time; an empty
 * list when none does. Patterns see at most the first 4096 characters.
 */
function parseLine(patterns, text) {
	const subject = text.length > MATCH_LIMIT ? text.slice(0, MATCH_LIMIT) : text;
	for (const pattern of patterns) {
		const match = pattern.regex.exec(subject);
		const groups = match?.groups;
		if (!groups) continue;
		const frame = pattern.frame && groups[pattern.frame] !== undefined && groups[pattern.frame] !== '' ? groups[pattern.frame] : undefined;
		const samples = [];
		if (pattern.stages) {
			for (const stage of pattern.stages) {
				const ms = toMs(groups[stage], pattern.scale);
				if (ms !== undefined) samples.push({ stage, ms, frame });
			}
		} else {
			const stage = groups.stage?.trim();
			const ms = toMs(groups.ms, pattern.scale);
			if (stage && ms !== undefined) samples.push({ stage, ms, frame });
		}
		if (samples.length) return samples;
	}
	return [];
}

module.exports = { compilePatterns, parseLine, MATCH_LIMIT, UNITS };
