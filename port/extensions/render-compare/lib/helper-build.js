'use strict';
// Compiles the helper (helper/*.swift) with the user's own Xcode into the extension's global storage, once per Swift
// compiler, architecture and source version, as xcode-previews builds its kit (port/extensions/xcode-previews/lib/kit-build.js).
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const ARCH = os.machine?.() === 'x86_64' ? 'x86_64' : 'arm64';
const DEPLOYMENT = '13.0';
const NAME = 'render-compare-helper';

async function sources(dir) {
	return (await fs.promises.readdir(dir)).filter(name => name.endsWith('.swift')).sort().map(name => path.join(dir, name));
}

/** A folder name that changes with the compiler, the target and the helper's sources. */
async function cacheKey({ files, compiler }) {
	const hash = crypto.createHash('sha256').update(`${compiler}\0${ARCH}\0${DEPLOYMENT}\0-O\0`);
	for (const file of files) hash.update(path.basename(file)).update(await fs.promises.readFile(file));
	return hash.digest('hex').slice(0, 16);
}

function compileArgs({ files, out, arch = ARCH }) {
	return ['swiftc', '-O', '-swift-version', '5', '-target', `${arch}-apple-macos${DEPLOYMENT}`, '-module-name', 'RenderCompareHelper', '-o', out, ...files];
}

/** execFile as a promise of { code, stdout, stderr }; never rejects for a non-zero exit. */
function run(file, args, { signal } = {}) {
	return new Promise(resolve => {
		childProcess.execFile(file, args, { signal, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? (error?.message ?? '')) });
		});
	});
}

const building = new Map();

/** Returns the path of the helper, building it when the folder for this key has none. */
async function ensureHelper({ sourceDir, storageDir, run: exec = run, signal }) {
	const files = await sources(sourceDir);
	const version = await exec('xcrun', ['swiftc', '--version'], { signal });
	if (version.code !== 0) throw new Error('Render Compare needs Xcode or its command line tools: xcrun swiftc is not available.');
	const key = await cacheKey({ files, compiler: version.stdout.trim() || version.stderr.trim() });
	const dir = path.join(storageDir, 'helper', key);
	const binary = path.join(dir, NAME);
	if (fs.existsSync(binary)) return binary;
	if (!building.has(dir)) {
		building.set(dir, build({ files, dir, binary, exec, signal }).finally(() => building.delete(dir)));
	}
	return building.get(dir);
}

async function build({ files, dir, binary, exec, signal }) {
	const scratch = `${dir}.tmp-${process.pid}-${Date.now()}`;
	await fs.promises.mkdir(scratch, { recursive: true });
	try {
		const out = path.join(scratch, NAME);
		const result = await exec('xcrun', compileArgs({ files, out }), { signal });
		if (result.code !== 0) {
			const error = result.stderr.trim().split('\n').find(line => /error/.test(line)) ?? result.stderr.trim();
			throw new Error(`The Render Compare helper did not compile: ${error}`);
		}
		await fs.promises.rename(scratch, dir).catch(error => {
			// A second window built the same key first.
			if (!fs.existsSync(binary)) throw error;
		});
	} finally {
		await fs.promises.rm(scratch, { recursive: true, force: true });
	}
	// Older builds of the helper are no longer used.
	const parent = path.dirname(dir);
	for (const name of await fs.promises.readdir(parent).catch(() => [])) {
		if (name !== path.basename(dir) && !name.includes('.tmp-')) await fs.promises.rm(path.join(parent, name), { recursive: true, force: true }).catch(() => {});
	}
	return binary;
}

module.exports = { ARCH, DEPLOYMENT, ensureHelper, cacheKey, compileArgs, sources, run };
