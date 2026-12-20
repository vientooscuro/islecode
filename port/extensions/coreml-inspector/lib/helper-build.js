'use strict';
// Compiles the helper (helper/*.swift) with the user's own Xcode into the extension's global storage, once per Xcode
// build, macOS SDK, architecture and source version, as port/extensions/xcode-previews/lib/kit-build.js does for the
// preview library. Older builds are removed after a new one succeeds.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { errorLine } = require('./exec');

const ARCH = os.machine() === 'x86_64' ? 'x86_64' : 'arm64';
const DEPLOYMENT = '13.0';
const BINARY = 'coreml-inspector-helper';
const exists = file => fs.promises.access(file).then(() => true, () => false);

async function sources(dir) {
	return (await fs.promises.readdir(dir)).filter(name => name.endsWith('.swift')).sort().map(name => path.join(dir, name));
}

/** A folder name that changes with the Xcode build, the SDK, the architecture and the helper's sources. */
async function cacheKey({ files, xcodeBuild, sdkVersion, arch = ARCH }) {
	const hash = crypto.createHash('sha256').update(`${xcodeBuild}\0${sdkVersion}\0${arch}\0${DEPLOYMENT}\0-O\0`);
	for (const file of files) {
		hash.update(path.basename(file)).update('\0').update(await fs.promises.readFile(file));
	}
	return hash.digest('hex').slice(0, 16);
}

function compileArgs({ files, out, arch = ARCH }) {
	return ['--sdk', 'macosx', 'swiftc', '-O', '-swift-version', '5', '-target', `${arch}-apple-macos${DEPLOYMENT}`, '-module-name', 'CoreMLInspectorHelper', '-o', out, ...files];
}

/**
 * The path of the helper binary, building it when the folder for this key has none. `run(file, args, options)`
 * resolves { code, stdout, stderr } (lib/exec.js capture). `onBuild` is called before a build starts.
 */
async function ensureHelper({ helperDir, storageDir, run, signal, onBuild }) {
	const files = await sources(helperDir);
	const [version, sdkVersion] = await Promise.all([run('xcodebuild', ['-version'], { signal }), run('xcrun', ['--sdk', 'macosx', '--show-sdk-version'], { signal })]);
	if (version.code !== 0 || sdkVersion.code !== 0) {
		throw Object.assign(new Error('Xcode is not installed or not selected (xcode-select). The helper that loads models is built with it.'), { code: 'no-xcode' });
	}
	const key = await cacheKey({ files, xcodeBuild: version.stdout.trim(), sdkVersion: sdkVersion.stdout.trim() });
	const root = path.join(storageDir, 'helper');
	const dir = path.join(root, key);
	const binary = path.join(dir, BINARY);
	if (await exists(binary)) {
		return binary;
	}
	onBuild?.();
	const scratch = `${dir}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
	await fs.promises.mkdir(scratch, { recursive: true });
	try {
		const out = path.join(scratch, BINARY);
		const build = await run('xcrun', compileArgs({ files, out }), { signal, timeoutMs: 10 * 60 * 1000 });
		if (build.aborted) {
			throw Object.assign(new Error('Cancelled.'), { code: 'cancelled' });
		}
		if (build.code !== 0) {
			throw Object.assign(new Error(`The Core ML helper did not compile: ${errorLine(build)}`), { code: 'build-failed' });
		}
		const sign = await run('codesign', ['-f', '-s', '-', out], { signal });
		if (sign.code !== 0) {
			throw Object.assign(new Error(`The Core ML helper could not be signed: ${errorLine(sign)}`), { code: 'build-failed' });
		}
		await fs.promises.rename(scratch, dir).catch(async error => {
			// Another window built the same key first.
			if (!(await exists(binary))) {
				throw error;
			}
		});
	} finally {
		await fs.promises.rm(scratch, { recursive: true, force: true });
	}
	for (const name of await fs.promises.readdir(root).catch(() => [])) {
		if (name !== key && !name.includes('.tmp-')) {
			await fs.promises.rm(path.join(root, name), { recursive: true, force: true }).catch(() => {});
		}
	}
	return binary;
}

module.exports = { ensureHelper, cacheKey, compileArgs, sources, ARCH, DEPLOYMENT, BINARY };
