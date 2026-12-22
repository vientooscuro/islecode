'use strict';
// A message without its variable parts, so that repeats of it group together.

function patternOf(event) {
	if (event.pattern === undefined) {
		const message = event.message || event.lines[0] || '';
		event.pattern = message
			.slice(0, 300)
			.replace(/"[^"]*"/g, '"*"')
			.replace(/(^|[^A-Za-z])'[^']*'/g, "$1'*'")
			.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '*')
			.replace(/\b[0-9a-f]{8,}\b/gi, word => (/\d/.test(word) ? '*' : word))
			.replace(/\d[\d.:]*/g, '*')
			.replace(/\s+/g, ' ')
			.trim();
	}
	return event.pattern;
}

module.exports = { patternOf };
