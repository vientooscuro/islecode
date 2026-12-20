'use strict';
// Build settings as the project stores them, and which layer an effective value comes from: the target's own settings, its
// xcconfig, the project's settings, the project's xcconfig. What Xcode adds below those (its defaults) is only known
// from `xcodebuild -showBuildSettings`, so resolved values are a separate, optional input.
const path = require('node:path');
const { projectPath } = require('./safe');

const MAX_DEPTH = 8;
const INCLUDE = /^#include\??\s+"([^"]+)"/;

function parseXcconfig(text) {
	const entries = new Map();
	const includes = [];
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.replace(/\/\/.*$/, '').trim();
		const include = INCLUDE.exec(line);
		if (include) {
			includes.push(include[1]);
			continue;
		}
		const assignment = /^([A-Za-z0-9_]+(?:\[[^\]]*\])*)\s*=\s*(.*)$/.exec(line);
		if (assignment) {
			entries.set(assignment[1], assignment[2]);
		}
	}
	return { entries, includes };
}

/** The settings of an xcconfig with the files it includes (later lines and the file itself win). `read` returns text or undefined. */
async function loadXcconfig(file, read, depth = 0, seen = new Set()) {
	const merged = new Map();
	if (depth > MAX_DEPTH || seen.has(file)) {
		return merged;
	}
	seen.add(file);
	const text = await read(file);
	if (text === undefined) {
		return merged;
	}
	const { entries, includes } = parseXcconfig(text);
	for (const include of includes) {
		const resolved = projectPath(include, path.posix.dirname(file));
		if (resolved) {
			for (const [key, value] of await loadXcconfig(resolved, read, depth + 1, seen)) {
				merged.set(key, value);
			}
		}
	}
	for (const [key, value] of entries) {
		merged.set(key, value);
	}
	return merged;
}

const text = value => (Array.isArray(value) ? value.join(' ') : String(value));

/** The layers that give a configuration its values, lowest priority first. `xcconfigs` maps a file path to its loaded settings. */
function layers(project, targetId, configName, xcconfigs) {
	const out = [];
	const add = (source, owner) => {
		const config = project.configurations(owner).find(candidate => candidate.name === configName);
		if (!config) {
			return;
		}
		if (config.xcconfig && xcconfigs[config.xcconfig]) {
			out.push({ source: `${source} xcconfig`, level: undefined, settings: xcconfigs[config.xcconfig] });
		}
		out.push({ source, level: source, settings: new Map(Object.entries(config.settings)) });
	};
	add('project', project.rootId);
	if (targetId) {
		add('target', targetId);
	}
	return out;
}

/** Key to `{ value, source }`: the highest layer that sets the key wins. */
function effective(stack) {
	const values = new Map();
	for (const layer of stack) {
		for (const [key, value] of layer.settings) {
			values.set(key, { value: text(value), source: layer.source, level: layer.level });
		}
	}
	return values;
}

/** The table of the Build Settings tab: stored and resolved settings that match `search`, by key. */
function rows(values, resolved, search) {
	const needle = search.trim().toLowerCase();
	const match = (key, value) => needle === '' || key.toLowerCase().includes(needle) || value.toLowerCase().includes(needle);
	const out = [];
	for (const [key, entry] of values) {
		if (match(key, entry.value)) {
			out.push({ key, value: entry.value, source: entry.source, level: entry.level });
		}
	}
	for (const [key, value] of Object.entries(resolved ?? {})) {
		if (!values.has(key) && match(key, String(value))) {
			out.push({ key, value: String(value), source: 'resolved', level: undefined });
		}
	}
	return out.sort((a, b) => a.key.localeCompare(b.key));
}

module.exports = { parseXcconfig, loadXcconfig, layers, effective, rows };
