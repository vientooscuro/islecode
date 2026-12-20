'use strict';
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const { promisify } = require('node:util');
const { measurement } = require('./build-progress');
const execFile = promisify(require('node:child_process').execFile);

const HELPER = path.join(__dirname, '../progress/build-progress');
const TOOL = '/usr/bin/xcodebuild';
const SERVICE = 'SharedFrameworks/SwiftBuild.framework/PlugIns/SWBBuildService.bundle/Contents/MacOS/SWBBuildService';
const OVERRIDES = ['SWBBUILDSERVICE_PATH', 'XCBBUILDSERVICE_PATH', 'SWBBUILDSERVICE_BUNDLE_PATH', 'XCBBUILDSERVICE_BUNDLE_PATH',
	'SWIFTBUILD_LAUNCH_IN_PROCESS', 'XCBUILD_LAUNCH_IN_PROCESS', 'ISLECODE_SWB_SERVICE', 'ISLECODE_SWB_PROGRESS'];

// Only opt in for a local Xcode with the known Swift Build service. Respect
// custom runners, alternate services and the Xcode selected for this invocation.
async function service(file, read, helper) {
	if (process.platform !== 'darwin' || typeof file !== 'string' || OVERRIDES.some(name => read(name) !== undefined)) return;
	try {
		if (!(await fs.promises.stat(helper)).isFile()) return;
		await fs.promises.access(helper, fs.constants.X_OK);
		// SweetPad can resolve a bare command in a login shell with a different Xcode.
		if (file === 'xcodebuild') {
			const dirs = (read('PATH') ?? '').split(':');
			const relative = dirs.findIndex(dir => !path.isAbsolute(dir));
			// A relative directory only makes the search ambiguous after this point.
			const PATH = (relative === -1 ? dirs : dirs.slice(0, relative)).join(':');
			if (!PATH) return;
			file = (await execFile('/usr/bin/which', [file], { env: { PATH }, timeout: 1000 })).stdout.trim();
		}
		if (file !== TOOL && !(path.isAbsolute(file) && file.endsWith('.app/Contents/Developer' + TOOL))) return;
		const directory = read('DEVELOPER_DIR');
		const selected = directory ? { DEVELOPER_DIR: directory } : {};
		const developer = file === TOOL
			? (await execFile('/usr/bin/xcode-select', ['-p'], { env: selected, timeout: 1000 })).stdout.trim()
			: file.slice(0, -TOOL.length);
		if (!path.isAbsolute(developer) || !developer.endsWith('.app/Contents/Developer')) return;
		const executable = path.join(path.dirname(developer), SERVICE);
		if (!(await fs.promises.stat(executable)).isFile()) return;
		await fs.promises.access(executable, fs.constants.X_OK);
		return executable;
	} catch {
		// A source checkout or another Xcode version still has the build log.
	}
}

// Keep progress off stdout/stderr. Both can feed xcbeautify, the task terminal
// or a compiler diagnostic matcher. One private socket belongs to one attempt.
async function listen(onProgress) {
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'isle-swb-'));
	const address = path.join(dir, 'p');
	const clients = new Set();
	let closed = false;
	const server = net.createServer(client => {
		client.on('error', () => client.destroy());
		if (closed) return client.destroy();
		clients.add(client);
		client.once('close', () => clients.delete(client));
		let pending = '';
		client.on('data', chunk => {
			const lines = (pending + chunk.toString('ascii')).split('\n');
			pending = lines.pop();
			if (pending.length > 64) client.destroy();
			for (const line of lines) {
				const row = /^(\d{1,9}) (\d{1,9}) (-?\d{1,3}\.\d{4})$/.exec(line);
				if (!row || closed) continue;
				const value = measurement({ completed: Number(row[1]), total: Number(row[2]), percent: Number(row[3]) });
				if (value) onProgress(value);
			}
		});
	});
	const close = async () => {
		closed = true;
		for (const client of clients) client.destroy();
		if (server.listening) server.close();
		await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
	};
	try {
		if (Buffer.byteLength(address) >= 104) throw new Error('Socket path too long');
		await new Promise((resolve, reject) => {
			server.on('error', reject);
			server.listen(address, resolve);
		});
		return { address, close };
	} catch {
		await close();
	}
}

async function withProgress(file, options, run, helper = HELPER) {
	const read = options.readEnvironment ?? (name => (options.env ?? process.env)[name]);
	const executable = await service(file, read, helper);
	if (!executable || !options.onBuildProgress || options.signal?.aborted) return run(options);
	const channel = await listen(options.onBuildProgress).catch(() => {});
	if (!channel) return run(options);
	try {
		const env = {
			...(options.env ?? process.env), SWBBUILDSERVICE_PATH: helper,
			ISLECODE_SWB_SERVICE: executable, ISLECODE_SWB_PROGRESS: channel.address,
		};
		return await run({ ...options, env });
	} finally {
		await channel.close();
	}
}

module.exports = { withProgress };
