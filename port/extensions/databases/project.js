'use strict';

// A database project: a folder whose .islecode/database.json lists its connections. The file
// stands in for the workspace state, so the connections stay with the folder. It holds no password.

const { randomUUID } = require('node:crypto');
const { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const marker = path.join('.islecode', 'database.json');
const engines = ['postgres', 'mysql', 'mariadb', 'mongodb', 'sqlite', 'files', 'ozma'];
const texts = ['id', 'engine', 'name', 'host', 'user', 'database', 'authSource', 'path', 'username'];

// Line breaks and characters that reorder text could forge the lines of a question about a connection.
const hidden = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
const visible = text => text.replace(hidden, '');
const shownTexts = ['name', 'host', 'user', 'username', 'database', 'authSource'];

// The longest name DNS allows, so that a question can show a server in full.
const longest = 253;

// The address of a login, checked the same way whether it was typed or read from a project.
function reachable({ engine, host, port, database, user }) {
	if (engine === 'ozma') {
		return !!host && [host, database].every(address => {
			if (!address || /^[\w-]+$/.test(address)) return (address?.length ?? 0) <= longest;
			try {
				const url = new URL(address);
				return url.hostname.length <= longest && !(url.username || url.password || url.search || url.hash);
			} catch { return false; }
		});
	}
	return /^[\w.:-]+$/.test(host ?? '') && host.length <= longest && Number.isInteger(port) && port >= 1 && port <= 65535 && !!database && (!!user || engine === 'mongodb');
}

// Only the known fields, each of its own type: the file can be edited by hand.
function profile(value) {
	if (!value || typeof value !== 'object' || !engines.includes(value.engine)) return;
	const kept = {};
	for (const key of texts) if (typeof value[key] === 'string') kept[key] = value[key];
	for (const key of ['port', 'used']) if (Number.isInteger(value[key])) kept[key] = value[key];
	for (const key of ['tls', 'production', 'remember', 'confidential']) if (typeof value[key] === 'boolean') kept[key] = value[key];
	if (Array.isArray(value.paths) && value.paths.every(file => typeof file === 'string')) kept.paths = value.paths;
	if (!kept.id || !kept.name || shownTexts.some(key => kept[key] && kept[key] !== visible(kept[key]))) return;
	if (kept.engine === 'sqlite') return kept.path ? kept : undefined;
	if (kept.engine === 'files') return kept.paths?.length ? kept : undefined;
	// A file that leaves TLS out does not get an open connection by that.
	if (kept.engine !== 'ozma') kept.tls ??= true;
	return reachable(kept) ? kept : undefined;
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
		// Two connections under one id could swap places between a decision and its use.
		if (connections.includes(undefined) || new Set(connections.map(p => p.id)).size !== connections.length) throw Error();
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
			// A link in the folder could lead the write to a file outside the project.
			if (!lstatSync(path.dirname(file)).isDirectory()) throw Error('.islecode is not a folder of this project.');
			const next = file + '.' + randomUUID();
			try {
				writeFileSync(next, JSON.stringify({ version: 1, connections: value }, null, '\t') + '\n', { flag: 'wx' });
				renameSync(next, file);
			} catch (error) {
				rmSync(next, { force: true });
				throw error;
			}
			connections = value;
		},
	};
}

module.exports = { open, marker, reachable, visible };
