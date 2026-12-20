'use strict';
// Compiles the helper (helper/*.swift) with the user's own Xcode into the extension's global storage, once per Xcode
// build, macOS SDK, architecture and source version, as xcode-previews builds its kit (lib/kit-build.js there). Older
// builds are removed after a new one succeeds.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ARCH = os.machine() === 'x86_64' ? 'x86_64' : 'arm64';
// MTLBinding reflection (bufferStructType of a compute pipeline) is macOS 13.
const DEPLOYMENT = '13.0';
const PRODUCT = 'MetalSandboxHelper';

async function sources(dir) {
	const names = (await fs.promises.readdir(dir)).filter(name => name.endsWith('.swift')).sort();
	return names.map(name => path.join(dir, name));
}

/** A folder name that changes with the Xcode build, the SDK, the architecture and the helper's sources. */
async function cacheKey({ files, xcodeBuild, sdkVersion, arch = ARCH }) {
	const hash = crypto.createHash('sha256').update(`${xcodeBuild}\0${sdkVersion}\0${arch}\0${DEPLOYMENT}\0-O\0`);
	for (const file of files) {
		hash.update(path.basename(file)).update('\0').update(await fs.promises.readFile(file));
	}
	return hash.digest('hex').slice(0, 16);
}

function buildArgs({ files, out, arch = ARCH }) {
	return ['--sdk', 'macosx', 'swiftc', '-O', '-target', `${arch}-apple-macos${DEPLOYMENT}`, '-module-name', PRODUCT, '-o', out, ...files];
}

const building = new Map();
const exists = file => fs.promises.access(file).then(() => true, () => false);

/**
 * The path of the helper executable, built when the folder for this key has none. `run(file, args, options)` resolves
 * { code, stdout, stderr }. Two panels asking at once share one build, which a cancelled run does not stop.
 */
async function ensureHelper({ helperDir, storageDir, run, onBuild }) {
	const files = await sources(helperDir);
	const [version, sdkVersion] = await Promise.all([run('xcodebuild', ['-version']), run('xcrun', ['--sdk', 'macosx', '--show-sdk-version'])]);
	if (version.code !== 0 || sdkVersion.code !== 0) {
		throw new Error('Xcode is not installed or not selected (xcode-select -p). The sandbox builds its helper with Xcode.');
	}
	const key = await cacheKey({ files, xcodeBuild: version.stdout.trim(), sdkVersion: sdkVersion.stdout.trim() });
	const root = path.join(storageDir, 'helper');
	const dir = path.join(root, key);
	const product = path.join(dir, PRODUCT);
	if (await exists(product)) return product;
	if (!building.has(dir)) {
		const job = build({ files, root, dir, product, run, onBuild }).finally(() => building.delete(dir));
		building.set(dir, job);
	}
	return building.get(dir);
}

async function build({ files, root, dir, product, run, onBuild }) {
	onBuild?.();
	const scratch = `${dir}.tmp-${process.pid}`;
	await fs.promises.mkdir(scratch, { recursive: true });
	try {
		const out = path.join(scratch, PRODUCT);
		const result = await run('xcrun', buildArgs({ files, out }), { timeoutMs: 600000 });
		if (result.code !== 0) {
			const error = result.stderr.trim().split('\n').find(line => /error/.test(line)) ?? result.stderr.trim();
			throw new Error(`The sandbox helper did not compile: ${error || (result.timedOut ? 'timed out' : `swiftc exited with ${result.code}`)}`);
		}
		await fs.promises.rename(scratch, dir).catch(async error => {
			// Another window built the same key first.
			if (!(await exists(product))) throw error;
		});
		for (const name of await fs.promises.readdir(root)) {
			if (name !== path.basename(dir) && !name.includes('.tmp-')) await fs.promises.rm(path.join(root, name), { recursive: true, force: true });
		}
	} finally {
		await fs.promises.rm(scratch, { recursive: true, force: true });
	}
	return product;
}

module.exports = { ensureHelper, cacheKey, buildArgs, sources, ARCH, DEPLOYMENT, PRODUCT };
