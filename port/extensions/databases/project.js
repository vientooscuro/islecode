'use strict';

// A database project: a folder whose .islecode/database.json lists its connections. The file
// stands in for the workspace state, so the connections stay with the folder. It holds no password.

const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const marker = path.join('.islecode', 'database.json');
const engines = ['postgres', 'mysql', 'mariadb', 'mongodb', 'sqlite', 'files', 'ozma'];
const texts = ['id', 'engine', 'name', 'host', 'user', 'database', 'authSource', 'path'];

// Only the known fields, each of its own type: the file can be edited by hand.
function profile(value) {
	if (!value || typeof value !== 'object' || !engines.includes(value.engine)) return;
	const kept = {};
	for (const key of texts) if (typeof value[key] === 'string') kept[key] = value[key];
	for (const key of ['port', 'used']) if (Number.isInteger(value[key])) kept[key] = value[key];
	for (const key of ['tls', 'production', 'remember']) if (typeof value[key] === 'boolean') kept[key] = value[key];
	if (Array.isArray(value.paths) && value.paths.every(file => typeof file === 'string')) kept.paths = value.paths;
	if (!kept.id || !kept.name) return;
	const address = kept.engine === 'sqlite' ? kept.path : kept.engine === 'files' ? kept.paths?.length : kept.host;
	return address ? kept : undefined;
}

// Undefined when the folder is not a database project. `rest` keeps everything but the connections.
function open(folder, rest) {
	if (!folder) return;
	const file = path.join(folder, marker);
	let text;
	try { text = readFileSync(file, 'utf8'); } catch { return; }
	let connections = [], problem;
	try {
		const content = JSON.parse(text);
		if (content?.version !== 1 || !Array.isArray(content.connections)) throw Error();
		connections = content.connections.map(profile);
		if (connections.includes(undefined)) throw Error();
	} catch {
		connections = [];
		problem = 'The connections in .islecode/database.json cannot be read. Fix or delete the file, then reopen the project.';
	}
	return {
		problem,
		get: (key, fallback) => key === 'connections' ? connections : rest?.get(key, fallback) ?? fallback,
		// Synchronous, so that two changes cannot overwrite each other.
		async update(key, value) {
			if (key !== 'connections') return rest?.update(key, value);
			// What a person wrote there is worth more than a saved connection.
			if (problem) throw Error(problem);
			const next = file + '.new';
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(next, JSON.stringify({ version: 1, connections: value }, null, '\t') + '\n');
			renameSync(next, file);
			connections = value;
		},
	};
}

module.exports = { open, marker };
