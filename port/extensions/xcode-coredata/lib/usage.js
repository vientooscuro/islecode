'use strict';
// Where Swift and Objective-C code still uses a name after an entity or property was renamed. Nothing is changed:
// the lines are listed for the person (a class name, an entity name in a string, a key path, a property access).

const { wordPattern } = require('./rename');

const MAX_LINES = 500;
const MAX_LINE_LENGTH = 300;

/** `files` is [{ path, text }]. `target` is { entity, className, property? }. Returns [{ path, line, column, text }]. */
function findUsages(files, target) {
	const found = [];
	const className = target.className || target.entity;
	const patterns = [];
	if (target.property === undefined) {
		patterns.push(wordPattern(target.entity), ...(className !== target.entity ? [wordPattern(className)] : []));
	}
	const property = target.property;
	// A property is reached as `.name` too, so a dot before it is not a stop.
	const propertyPatterns = property === undefined ? [] : [new RegExp(`(?<![A-Za-z0-9_])${property.replace(/[^\w]/g, '')}(?![A-Za-z0-9_])`)];
	for (const file of files) {
		// A property name alone is common: it counts in a file that also mentions the entity or its class.
		if (property !== undefined && !wordPattern(target.entity).test(file.text) && !wordPattern(className).test(file.text) && !new RegExp(`["']${property.replace(/[^\w]/g, '')}["']|#keyPath\\([^)]*\\b${property.replace(/[^\w]/g, '')}\\b`).test(file.text)) {
			continue;
		}
		const lines = file.text.split('\n');
		for (let index = 0; index < lines.length && found.length < MAX_LINES; index++) {
			const line = lines[index];
			if (line.length > 2000) {
				continue;
			}
			for (const pattern of [...patterns, ...propertyPatterns]) {
				pattern.lastIndex = 0;
				const hit = pattern.exec(line);
				if (hit) {
					found.push({ path: file.path, line: index + 1, column: hit.index + 1, text: line.trim().slice(0, MAX_LINE_LENGTH) });
					break;
				}
			}
		}
		if (found.length >= MAX_LINES) {
			break;
		}
	}
	return found;
}

module.exports = { findUsages, MAX_LINES };
