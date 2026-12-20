'use strict';
// Compiles the kit (kit/*.swift, *.m) with the user's own Xcode into the extension's global storage, once per
// Xcode build, SDK and source version. The product targets the local simulator only and goes into no archive.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_EXTENSIONS = new Set(['.swift', '.m', '.h']);
const ARCH = require('node:os').machine() === 'x86_64' ? 'x86_64' : 'arm64';
const DEPLOYMENT = '17.0';

async function sources(dir) {
	const names = (await fs.promises.readdir(dir)).filter(name => SOURCE_EXTENSIONS.has(path.extname(name))).sort();
	return names.map(name => path.join(dir, name));
}

/** A folder name that changes with the Xcode build, the SDK and the kit's own sources. */
async function cacheKey({ files, xcodeBuild, sdkVersion }) {
	const hash = crypto.createHash('sha256').update(`${xcodeBuild}\0${sdkVersion}\0${ARCH}\0${DEPLOYMENT}\0-O\0`);
	for (const file of files) {
		hash.update(path.basename(file)).update(await fs.promises.readFile(file));
	}
	return hash.digest('hex').slice(0, 16);
}

function objectiveCArgs({ sdk, file, out, arch = ARCH }) {
	return ['clang', '-target', `${arch}-apple-ios${DEPLOYMENT}-simulator`, '-isysroot', sdk, '-fobjc-arc', '-c', file, '-o', out];
}

function linkArgs({ sdk, header, objects, swiftFiles, out, arch = ARCH }) {
	return ['--sdk', 'iphonesimulator', 'swiftc', '-O', '-target', `${arch}-apple-ios${DEPLOYMENT}-simulator`, '-emit-library', '-module-name', 'RSPreviewKit', '-import-objc-header', header, '-o', out, '-Xlinker', '-install_name', '-Xlinker', '@rpath/RSPreviewKit.dylib', ...objects, ...swiftFiles];
}

/**
 * Returns the path of RSPreviewKit.dylib, building it when the folder for this key has none. `run(file, args)` is
 * exec.capture's shape and resolves { code, stdout, stderr }.
 */
async function ensureKit({ kitDir, storageDir, run, signal }) {
	const files = await sources(kitDir);
	const [version, sdkPath, sdkVersion] = await Promise.all([
		run('xcodebuild', ['-version']),
		run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path']),
		run('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version']),
	]);
	if (version.code !== 0 || sdkPath.code !== 0) {
		throw new Error('Xcode command line tools are not installed or not selected.');
	}
	const key = await cacheKey({ files, xcodeBuild: version.stdout.trim(), sdkVersion: sdkVersion.stdout.trim() });
	const dir = path.join(storageDir, 'kit', key);
	const dylib = path.join(dir, 'RSPreviewKit.dylib');
	if (fs.existsSync(dylib)) {
		return dylib;
	}
	const scratch = `${dir}.tmp-${process.pid}`;
	await fs.promises.mkdir(scratch, { recursive: true });
	try {
		const sdk = sdkPath.stdout.trim();
		const objects = [];
		for (const file of files.filter(item => item.endsWith('.m'))) {
			const out = path.join(scratch, `${path.basename(file, '.m')}.o`);
			const result = await run('xcrun', objectiveCArgs({ sdk, file, out }), { signal });
			if (result.code !== 0) {
				throw new Error(`The preview library did not compile: ${result.stderr.trim().split('\n').find(line => /error/.test(line)) ?? result.stderr.trim()}`);
			}
			objects.push(out);
		}
		const out = path.join(scratch, 'RSPreviewKit.dylib');
		const link = await run('xcrun', linkArgs({ sdk, header: path.join(kitDir, 'Bridge.h'), objects, swiftFiles: files.filter(item => item.endsWith('.swift')), out }), { signal });
		if (link.code !== 0) {
			throw new Error(`The preview library did not compile: ${link.stderr.trim().split('\n').find(line => /error/.test(line)) ?? link.stderr.trim()}`);
		}
		const sign = await run('codesign', ['-f', '-s', '-', out], { signal });
		if (sign.code !== 0) {
			throw new Error(`The preview library could not be signed: ${sign.stderr.trim()}`);
		}
		await fs.promises.rename(scratch, dir).catch(async error => {
			// A second window built the same key first.
			if (!fs.existsSync(dylib)) {
				throw error;
			}
		});
	} finally {
		await fs.promises.rm(scratch, { recursive: true, force: true });
	}
	return dylib;
}

module.exports = { ARCH, ensureKit, cacheKey, sources, objectiveCArgs, linkArgs, DEPLOYMENT };
