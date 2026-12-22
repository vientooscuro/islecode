'use strict';
// Similar messages counted over the whole of the sources, not only the window.

const { mergeBackward, isStrict } = require('./reader');
const { compileFilter } = require('./filter');
const { patternOf } = require('./pattern');

const MAX_PATTERNS = 10_000;

async function groupMessages(sources, query, options = {}) {
	const filter = compileFilter(query);
	const groups = new Map();
	let total = 0;
	let other = 0;
	for (const source of sources) {
		source.strict ??= await isStrict(source.source);
	}
	const skip = filter.empty ? undefined : line => !filter.mayMatch(line);
	await mergeBackward(sources, { skip }, event => {
		if (!filter.matches(event)) {
			return true;
		}
		total++;
		const pattern = patternOf(event);
		const key = `${event.level}\0${pattern}`;
		const group = groups.get(key);
		if (group) {
			group.count++;
			if (event.time !== null) {
				group.first = event.time;
				group.last ??= event.time;
			}
		} else if (groups.size < MAX_PATTERNS) {
			groups.set(key, { pattern, level: event.level, count: 1, first: event.time, last: event.time, logger: event.logger });
		} else {
			other++;
		}
		return true;
	}, options);
	return { groups: [...groups.values()].sort((a, b) => b.count - a.count || (b.level ?? -1) - (a.level ?? -1)), total, other };
}

module.exports = { groupMessages };
