'use strict';
const path = require('node:path');

const TAG = /<(\/?)(FileRef|Group)\b([^>]*?)(\/?)>/g;
const LOCATION = /\blocation\s*=\s*"([^"]*)"/;

// "group:" is relative to the enclosing group, "container:" to the folder holding the workspace.
function locate(location, group, container) {
	const colon = location.indexOf(':');
	const rest = location.slice(colon + 1);
	switch (location.slice(0, colon)) {
		case 'absolute':
			return rest;
		case 'container':
			return path.join(container, rest);
		case 'group':
			return path.join(group, rest);
		default:
			return undefined;
	}
}

/** The .xcodeproj folders a workspace's contents.xcworkspacedata lists. */
function projectsOf(text, workspacePath) {
	const container = path.dirname(workspacePath);
	const stack = [container];
	const projects = [];
	for (const match of text.matchAll(TAG)) {
		const [, closing, tag, attributes, selfClosing] = match;
		if (closing) {
			if (tag === 'Group' && stack.length > 1) {
				stack.pop();
			}
			continue;
		}
		const location = LOCATION.exec(attributes)?.[1];
		const resolved = location === undefined ? undefined : locate(location, stack[stack.length - 1], container);
		if (tag === 'Group') {
			if (!selfClosing) {
				stack.push(resolved ?? stack[stack.length - 1]);
			}
		} else if (resolved?.endsWith('.xcodeproj')) {
			projects.push(resolved);
		}
	}
	return projects;
}

module.exports = { projectsOf };
