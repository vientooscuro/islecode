'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { GraphError } = require('./limits');

const LIMITS = new Map([['.memgraph', 256], ['.heapsnapshot', 64], ['.hprof', 256], ['.jsonl', 64], ['.json', 64]]);
const INVALID_FILE = 'Choose a local, regular memory snapshot file without symbolic links.';

async function readSnapshot(file, signal, start) {
	if (typeof file !== 'string' || !path.isAbsolute(file)) throw new GraphError(INVALID_FILE);
	const format = path.extname(file).toLowerCase();
	const limit = LIMITS.get(format);
	if (!limit) throw new GraphError(INVALID_FILE);
	if (format === '.memgraph' && process.platform !== 'darwin' && !start) throw new GraphError('Open Xcode memory graphs on a Mac.');
	let handle;
	try {
		signal.throwIfAborted();
		const before = await fs.promises.lstat(file);
		if (!before.isFile() || !before.size) throw new GraphError(INVALID_FILE);
		if (before.size > limit * 1024 * 1024) throw new GraphError('Choose a ' + format + ' file up to ' + limit + ' MiB.');
		handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
		const after = await handle.stat();
		if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size) throw new GraphError(INVALID_FILE);
		signal.throwIfAborted();
		if (format === '.memgraph') return await require('./apple').readApple({ fd: handle.fd }, signal, start);

		// The file can grow after stat. Limit the read itself as well.
		const data = Buffer.allocUnsafe(after.size);
		let offset = 0;
		while (offset < data.length) {
			const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
			if (!bytesRead) throw new GraphError(INVALID_FILE);
			offset += bytesRead;
			signal.throwIfAborted();
		}
		if (format === '.hprof') return require('./hprof').parseHprof(data);
		if (format === '.jsonl' || format === '.json' && /^\s*\{\s*"(type|address)"\s*:\s*"(?:ROOT|SHAPE|0x)/.test(data.toString('utf8', 0, 200))) {
			return require('./object-space').parseObjectSpace(data);
		}
		return require('./heap').parseHeap(data);
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof GraphError) throw error;
		throw new GraphError(handle ? 'Could not read the memory snapshot. Check the file format.' : INVALID_FILE);
	} finally {
		await handle?.close();
	}
}

module.exports = { readSnapshot, LIMITS };
