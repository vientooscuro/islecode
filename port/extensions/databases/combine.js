'use strict';

// The extension host's side of `combine`: it asks each source for its rows over that session's
// own agent connection, then hands them to the process in load.js. Neither server sees the other.

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { refusal, firstWord } = require('./readonly');
const { own, tooLong } = require('./shared');

const budget = 32 << 20;
const batch = 1000;
const identifier = /^[A-Za-z_]\w{0,62}$/;

const failure = (error, hint = error) => ({ error, hint });

function validate({ inputs, text }) {
	if (!Array.isArray(inputs) || inputs.length < 2 || inputs.length > 6) return 'Give 2 to 6 inputs.';
	const names = new Set();
	for (const input of inputs) {
		const name = input?.name;
		if (typeof name !== 'string' || !identifier.test(name) || /^sqlite_/i.test(name)) {
			return 'Name each input with letters, digits and underscores, starting with a letter.';
		}
		if (names.has(name.toLowerCase())) return 'Two inputs are named ' + name + '.';
		names.add(name.toLowerCase());
	}
	if (typeof text !== 'string' || !text.trim()) return 'Enter a query.';
	const refused = tooLong(text) || refusal(text, 'sqlite');
	if (refused) return refused;
	if (!['select', 'with', 'values'].includes(firstWord(text, 'sqlite'))) return 'Only a SELECT over the inputs is allowed.';
}

// Table columns need distinct names. A duplicate the final query names cannot be resolved for it.
function columnsOf(input, columns, text) {
	const taken = new Set();
	return columns.map((column, i) => {
		const base = column.name || 'column_' + (i + 1);
		let name = base;
		for (let n = 2; taken.has(name.toLowerCase()); n++) name = base + '_' + n;
		if (name !== base) {
			const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			if (new RegExp('(?<!\\w)' + escaped + '(?!\\w)', 'i').test(text)) {
				throw own(input + ': two columns are named ' + base + '. Give them distinct aliases.');
			}
		}
		taken.add(name.toLowerCase());
		return { name, type: column.type };
	});
}

// Runs the final query. Returns the reply and a way to stop it.
function load(tables, text, limit) {
	let child;
	const reply = new Promise((resolve, reject) => {
		child = execFile(process.execPath, [path.join(__dirname, 'load.js')], { maxBuffer: 32 << 20 }, (error, stdout) => {
			try {
				const reply = JSON.parse(stdout);
				if (reply.error) reject(Object.assign(Error(reply.error), { safe: reply.safe }));
				else resolve(reply.result);
			} catch {
				reject(own(error?.signal === 'SIGKILL' ? 'Time limit exceeded.' : 'The rows could not be combined.'));
			}
		});
		child.stdin.on('error', () => {});
		const write = value => child.stdin.write(JSON.stringify(value) + '\n');
		write({ text, limit });
		for (const { name, columns, rows } of tables) {
			write({ name, columns });
			for (let from = 0; from < rows.length; from += batch) write({ rows: rows.slice(from, from + batch) });
		}
		child.stdin.end();
	});
	return { reply, stop: () => child.kill('SIGKILL') };
}

// `session` finds a live session by the source id of an input.
function create({ session }) {
	const jobs = new Set();

	function abort(job, reply) {
		if (job.stopped) return;
		job.stopped = reply;
		for (const { source, id } of job.running) void session(source)?.agent().handle({ type: 'cancel', source, id });
		job.child?.stop();
	}

	// The refusal of one input, checked as `query` checks it and without reaching the database.
	async function refused({ name, source, text, item, args }) {
		const found = session(source);
		if (!found?.loaded) return 'This data source is no longer connected. Add it again.';
		if (args && Object.keys(args).length && found.profile.engine !== 'ozma') return 'Arguments are supported for Ozma only.';
		const { error } = await found.agent().handle({ type: 'check', source, text, item });
		return error;
	}

	async function check(request) {
		const invalid = validate(request);
		if (invalid) return failure(invalid);
		for (const input of request.inputs) {
			const error = await refused(input);
			if (error) return failure(input.name + ': ' + error);
		}
		return {};
	}

	async function run(request) {
		const checked = await check(request);
		if (checked.error) return checked;
		const { inputs, text, id } = request;
		const limit = Number.isInteger(request.limit) && request.limit > 0 ? Math.min(request.limit, 1000) : 1000;
		const job = { id, inputs, running: new Set() };
		jobs.add(job);
		const start = Date.now();
		try {
			// Sources answer side by side; the inputs of one source wait for each other.
			const queues = new Map();
			const results = await Promise.all(inputs.map(input => {
				const next = (queues.get(input.source) ?? Promise.resolve()).then(() => fetch(job, input));
				queues.set(input.source, next);
				return next;
			}));
			if (job.stopped) return job.stopped;
			let remaining = budget;
			const tables = inputs.map(({ name }, i) => {
				const { columns, rows, truncated } = results[i];
				let kept = 0;
				for (; kept < rows.length; kept++) {
					const size = rows[kept].reduce((size, value) => size + (value?.length ?? 8), 0);
					if (size > remaining) break;
					remaining -= size;
				}
				// A MongoDB filter that matches nothing has no columns, and a table needs one.
				return {
					name, empty: !columns.length, truncated: truncated || kept < rows.length,
					columns: columns.length ? columnsOf(name, columns, text) : [{ name: '_empty' }],
					rows: columns.length ? kept < rows.length ? rows.slice(0, kept) : rows : [],
				};
			});
			job.child = load(tables, text, limit);
			let result;
			try {
				result = await job.child.reply;
			} catch (error) {
				if (job.stopped) return job.stopped;
				const empty = tables.filter(t => t.empty).map(t => t.name);
				const note = empty.length ? ' (' + empty.join(', ') + ' returned no documents, so it has no columns)' : '';
				return failure(error.message + note, error.safe ? error.message + note : 'The query over the inputs failed.');
			}
			return job.stopped ?? { ...result, elapsed: Date.now() - start,
				inputs: tables.map(({ name, rows, truncated }) => ({ name, rows: rows.length, truncated })) };
		} catch (error) {
			return job.stopped ?? failure(error.message, error.safe ? error.message : 'The request failed.');
		} finally {
			jobs.delete(job);
		}
	}

	async function fetch(job, { name, source, text, item, args }) {
		if (job.stopped) return;
		const running = { source, id: randomUUID() };
		const found = session(source);
		if (!found) return abort(job, failure(name + ': The database was disconnected.'));
		found.touch();
		job.running.add(running);
		const reply = await found.agent().rows({ source, text, item, args, id: running.id });
		job.running.delete(running);
		// The first failure names the input and ends the others.
		if (reply.error) abort(job, failure(name + ': ' + reply.error, name + ': ' + reply.hint));
		return reply;
	}

	return {
		check, run,
		cancel(id) {
			for (const job of jobs) if (id !== undefined && job.id === id) abort(job, failure('Cancelled.'));
		},
		drop(source, reason) {
			for (const job of jobs) {
				const lost = job.inputs.find(input => input.source === source);
				if (lost) abort(job, failure(lost.name + ': ' + reason));
			}
		},
		reset(reason) {
			for (const job of jobs) abort(job, failure(reason));
		},
	};
}

module.exports = { create };
