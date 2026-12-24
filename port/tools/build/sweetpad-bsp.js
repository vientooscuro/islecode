// A cache between sourcekit-lsp and SweetPad's build server (`sweetpad bsp serve`). The server answers one question at a
// time, reads the project again for each and calls a target changed after each background prepare. sourcekit-lsp then
// asks for every target and its files again, and the compiler options of the file on screen waited behind that, so a
// completion came late or not at all. Here a known question is answered at once with the last answer. A change notice
// only marks answers as due: they are asked again in the background, and sourcekit-lsp hears of a target when its answer
// is a different one. The builds of the server get the lowest priority. fetch-builtin-extensions copies this file beside
// SweetPad's bundle, sweetpad-launch.sh starts it.
'use strict';
const { spawn } = require('node:child_process');

const TARGETS = 'workspace/buildTargets';
const SOURCES = 'buildTarget/sources';
const OPTIONS = 'textDocument/sourceKitOptions';
const PREPARE = 'buildTarget/prepare';
const CHANGED = 'buildTarget/didChange';

// What the server hears first: the options of a file somebody waits for, the other questions, then the repeats.
const FILE = 0, PROJECT = 1, REPEAT = 2;
// The server reports a build right after its reply to the prepare.
const REPORT_MS = 1000;

/** Calls `each` with the body of every `Content-Length` frame of `stream`. */
function readFrames(stream, each) {
	let chunks = [];
	let size = 0;
	let need = 0;
	stream.on('data', chunk => {
		chunks.push(chunk);
		size += chunk.length;
		if (size < need) return;
		let buffer = Buffer.concat(chunks);
		for (need = 0; ;) {
			const end = buffer.indexOf('\r\n\r\n');
			if (end < 0) break;
			const length = /content-length: *(\d+)/i.exec(buffer.toString('latin1', 0, end))?.[1];
			if (!length) throw new Error('a frame without Content-Length');
			need = end + 4 + Number(length);
			if (buffer.length < need) break;
			each(buffer.subarray(end + 4, need));
			buffer = buffer.subarray(need);
			need = 0;
		}
		chunks = [buffer];
		size = buffer.length;
	});
}

const frame = body => Buffer.concat([Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`), Buffer.from(body)]);

/**
 * `toServer` and `toClient` send the text of one message. `fromClient` and `fromServer` take one.
 * `quiet`: how long no build may have ended before the targets are checked again after one. `gather`: how long changed
 * targets are collected for one notice.
 */
function createCache({ toServer, toClient, quiet = 3000, gather = 200 }) {
	/** Key to `{ text, target, due }`. One target's Swift files share a key: swiftc compiles a module with one command. */
	const options = new Map();
	/** Target to `{ text, files }`, and target to the text of its description. */
	let sources = new Map();
	let targets;
	let targetsText;
	/** The questions to ask, by what they are for. A question is in one of them at most, and one is asked at a time. */
	const queues = [new Map(), new Map(), new Map()];
	let running;
	let count = 0;
	/** The prepares under way: id to targets. */
	const prepares = new Map();
	let prepared = { targets: new Set(), at: -Infinity };
	let recheck;
	const changed = new Set();
	let notice;

	const reply = (id, member, text) => toClient(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"${member}":${text}}`);

	function notify(uris) {
		for (const uri of uris) changed.add(uri);
		if (!changed.size) return;
		notice ??= setTimeout(() => {
			notice = undefined;
			const changes = [...changed].map(uri => ({ target: { uri }, kind: 2 }));
			changed.clear();
			toClient(JSON.stringify({ jsonrpc: '2.0', method: CHANGED, params: { changes } }));
		}, gather);
	}

	/** Puts a question in the queue `rank`, or a waiter with the same question. */
	function ask(rank, question, waiter) {
		const { key } = question;
		if (waiter && running?.key === key && (key !== SOURCES || waiter.targets.every(uri => running.asked.has(uri)))) {
			running.waiters.push(waiter);
			return;
		}
		const from = queues.findIndex(queue => queue.has(key));
		const entry = queues[from]?.get(key) ?? { ...question, waiters: [] };
		if (waiter) entry.waiters.push(waiter);
		if (from < 0 || rank < from) {
			queues[from]?.delete(key);
			queues[rank].set(key, entry);
		}
		next();
	}

	function next() {
		if (running) return;
		const queue = queues.find(queue => queue.size);
		if (!queue) return;
		const [key, question] = queue.entries().next().value;
		queue.delete(key);
		running = question;
		if (key === SOURCES) {
			// The server lists the files of every target for each question, so all are asked for at once.
			question.asked = new Set([...targets?.keys() ?? [], ...question.waiters.flatMap(waiter => waiter.targets)]);
			question.params = { targets: [...question.asked].map(uri => ({ uri })) };
		}
		question.id = `cache-${++count}`;
		toServer(JSON.stringify({ jsonrpc: '2.0', id: question.id, method: question.method, params: question.params }));
	}

	const sourcesOf = uris => `{"items":[${uris.flatMap(uri => sources.get(uri)?.text ?? []).join()}]}`;

	/** Keeps an answer. A target whose earlier answer was another one is news for the client. */
	function keep({ key, target, outdated }, result) {
		if (key === TARGETS) {
			const before = targets;
			targets = new Map(result.targets.map(item => [item.id.uri, JSON.stringify(item)]));
			targetsText = JSON.stringify(result);
			if (before) notify([...new Set([...before.keys(), ...targets.keys()])].filter(uri => before.get(uri) !== targets.get(uri)));
		} else if (key === SOURCES) {
			const before = sources;
			sources = new Map(result.items.map(item => [item.target.uri, { text: JSON.stringify(item), files: new Set(item.sources.map(source => source.uri)) }]));
			notify([...sources.keys()].filter(uri => before.has(uri) && before.get(uri).text !== sources.get(uri).text));
		} else {
			const before = options.get(key);
			// No options is not worth keeping: the project may be half written.
			if (result) options.set(key, { text: JSON.stringify(result), target, due: outdated });
			else options.delete(key);
			if (before && before.text !== options.get(key)?.text) notify([target]);
		}
	}

	function answered(message) {
		const question = running;
		running = undefined;
		const { key, waiters } = question;
		if (message.error) {
			if (options.has(key)) options.get(key).due = true;
			waiters.forEach(({ id }) => reply(id, 'error', JSON.stringify(message.error)));
		} else {
			keep(question, message.result);
			const text = key === TARGETS ? targetsText : key === SOURCES ? undefined : JSON.stringify(message.result ?? null);
			waiters.forEach(waiter => reply(waiter.id, 'result', text ?? sourcesOf(waiter.targets)));
			if (question.outdated) ask(REPEAT, { key, target: question.target, method: question.method, params: question.params });
		}
		next();
	}

	/** Asks for the targets and their files again. */
	function checkProject() {
		clearTimeout(recheck);
		recheck = undefined;
		if (targets) ask(REPEAT, { key: TARGETS, method: TARGETS });
		if (sources.size) ask(REPEAT, { key: SOURCES, method: SOURCES });
	}

	function checkWhenQuiet() {
		clearTimeout(recheck);
		recheck = setTimeout(() => prepares.size ? checkWhenQuiet() : checkProject(), quiet);
	}

	function serverChanged(changes) {
		const uris = changes && new Set(changes.map(change => change.target.uri));
		for (const entry of options.values()) {
			if (!uris || uris.has(entry.target)) entry.due = true;
		}
		if (running?.target !== undefined && (!uris || uris.has(running.target))) running.outdated = true;
		// A build puts header maps and generated files on disk, which the options name. It adds no target and no source
		// file, so those can wait for a pause. An edit of the project names every target, and cannot.
		const isBuild = uris && Date.now() - prepared.at < REPORT_MS && [...uris].every(uri => prepared.targets.has(uri))
			&& [...targets?.keys() ?? []].some(uri => !uris.has(uri));
		if (isBuild) {
			checkWhenQuiet();
			return;
		}
		if (running && running.target === undefined) running.outdated = true;
		checkProject();
	}

	function fromClient(body) {
		const message = JSON.parse(body);
		const { id, method, params } = message;
		if (id === undefined || ![TARGETS, SOURCES, OPTIONS].includes(method)) {
			if (method === PREPARE && id !== undefined) prepares.set(id, (params?.targets ?? []).map(target => target.uri));
			toServer(body);
		} else if (method === TARGETS) {
			if (targets) reply(id, 'result', targetsText);
			else ask(PROJECT, { key: TARGETS, method }, { id });
		} else if (method === SOURCES) {
			const uris = params.targets.map(target => target.uri);
			if (uris.every(uri => sources.has(uri))) reply(id, 'result', sourcesOf(uris));
			else ask(PROJECT, { key: SOURCES, method }, { id, targets: uris });
		} else {
			const target = params.target?.uri ?? '';
			const uri = params.textDocument.uri;
			const isShared = uri.endsWith('.swift') && sources.get(target)?.files.has(uri);
			const key = isShared ? `${target} swift` : `${target} ${uri}`;
			const known = options.get(key);
			if (known) reply(id, 'result', known.text);
			if (known && !known.due) return;
			if (known) known.due = false;
			ask(known ? REPEAT : FILE, { key, target, method, params }, known ? undefined : { id });
		}
	}

	function fromServer(body) {
		const message = JSON.parse(body);
		if (running && message.id === running.id && !message.method) {
			answered(message);
			return;
		}
		if (prepares.has(message.id) && !message.method) {
			prepared = { targets: new Set(prepares.get(message.id)), at: Date.now() };
			prepares.delete(message.id);
		}
		toClient(body);
		if (message.method === CHANGED) serverChanged(message.params?.changes);
	}

	return { fromClient, fromServer };
}

const NICEST = 20;
// Between two looks for a build, and how long to look after a message: xcodebuild starts its build service, whose
// compilers inherit the priority, some hundred milliseconds after itself.
const LOOK_MS = 200, LOOK_FOR_MS = 5000;

/** The calls of macOS that list and slow down processes, without starting one. */
function system() {
	const { dlopen, FFIType: { i32, u32, u64, ptr } } = require('bun:ffi');
	const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
		proc_listchildpids: { args: [i32, ptr, i32], returns: i32 },
		proc_name: { args: [i32, ptr, u32], returns: i32 },
		setpriority: { args: [i32, u32, i32], returns: i32 },
	});
	const pids = new Int32Array(1024), name = Buffer.alloc(64);
	return {
		children: pid => [...pids.subarray(0, Math.max(0, symbols.proc_listchildpids(pid, pids, pids.byteLength)))],
		nameOf: pid => name.toString('utf8', 0, Math.max(0, symbols.proc_name(pid, name, name.length))),
		slow: pid => void symbols.setpriority(0, pid, NICEST),
	};
}

/**
 * The server builds the whole scheme for the index, and nobody waits for that: the editor, the user's own builds and
 * Xcode's answers about the project come first. `nice` leaves all cores to it while nothing else wants them. The server
 * itself keeps its priority, as completion waits for it. Call the result when the server may start a build.
 */
function slowBuilds(server, { children, nameOf, slow }, { every = LOOK_MS, during = LOOK_FOR_MS } = {}) {
	const known = new Set();
	let until = 0;
	let timer;
	const look = () => {
		const builds = children(server).filter(pid => nameOf(pid) === 'xcodebuild');
		const found = [...builds, ...builds.flatMap(children)];
		for (const pid of found) if (!known.has(pid)) slow(pid);
		known.clear();
		for (const pid of found) known.add(pid);
		// The server may have the next build waiting behind this one.
		if (builds.length) until = Date.now() + during;
		if (Date.now() < until) timer = setTimeout(look, every).unref();
		else timer = undefined;
	};
	return () => {
		until = Date.now() + during;
		timer ??= setTimeout(look, 0).unref();
	};
}

function main([cli, ...args]) {
	// The launcher leaves the project's folder, so that Bun reads no configuration of the project.
	const server = spawn(cli, args, { cwd: process.env.SWEETPAD_BSP_FOLDER || undefined, stdio: ['pipe', 'pipe', 'inherit'] });
	let mayBuild = () => { };
	if (process.platform === 'darwin' && server.pid) {
		try {
			mayBuild = slowBuilds(server.pid, system());
		} catch (error) {
			console.error(`The priority of index builds stays: ${error.message}`);
		}
	}
	const { fromClient, fromServer } = createCache({
		toServer: body => {
			mayBuild();
			server.stdin.write(frame(body));
		},
		toClient: body => process.stdout.write(frame(body)),
	});
	readFrames(process.stdin, fromClient);
	readFrames(server.stdout, fromServer);
	// The server ends with its input, and this process with the server.
	process.stdin.on('end', () => server.stdin.end());
	server.stdin.on('error', () => { });
	process.stdout.on('error', () => process.exit(1));
	server.on('error', error => {
		console.error(`${cli}: ${error.message}`);
		process.exit(1);
	});
	server.on('close', code => process.stdout.write('', () => process.exit(code ?? 1)));
}

module.exports = { createCache, readFrames, frame, slowBuilds, system };
if (require.main === module) main(process.argv.slice(2));
