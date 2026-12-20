'use strict';
// Compiles the camera library (kit/*.m) with the user's own Xcode into the extension's global storage, once per Xcode
// build, SDK and source version, for both simulator architectures (an app built for x86_64 runs under Rosetta). The
// product is for the simulator SDK only and goes into no app, archive or device build.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_EXTENSIONS = new Set(['.m', '.h']);
const ARCHS = ['arm64', 'x86_64'];
const DEPLOYMENT = '15.0';
const FRAMEWORKS = ['Foundation', 'CoreGraphics', 'AVFoundation', 'CoreMedia', 'CoreVideo', 'CoreImage', 'QuartzCore', 'UIKit', 'ImageIO'];
const PRODUCT = 'RSSimulatorCamera.dylib';

async function sources(dir) {
	const names = (await fs.promises.readdir(dir)).filter(name => SOURCE_EXTENSIONS.has(path.extname(name))).sort();
	return names.map(name => path.join(dir, name));
}

/** A folder name that changes with the Xcode build, the SDK and the kit's own sources. */
async function cacheKey({ files, xcodeBuild, sdkVersion }) {
	const hash = crypto.createHash('sha256').update(`${xcodeBuild}\0${sdkVersion}\0${ARCHS.join(',')}\0${DEPLOYMENT}\0-O2\0`);
	for (const file of files) {
		hash.update(path.basename(file)).update('\0').update(await fs.promises.readFile(file));
	}
	return hash.digest('hex').slice(0, 16);
}

/** One clang call: every .m into one dylib for both simulator architectures. */
function compileArgs({ sdk, files, out }) {
	return [
		'--sdk', 'iphonesimulator', 'clang', ...ARCHS.flatMap(arch => ['-arch', arch]), `-mios-simulator-version-min=${DEPLOYMENT}`,
		'-isysroot', sdk, '-fobjc-arc', '-O2', '-dynamiclib', ...FRAMEWORKS.flatMap(name => ['-framework', name]),
		'-install_name', `@rpath/${PRODUCT}`, '-o', out, ...files.filter(file => file.endsWith('.m')),
	];
}

function firstError(stderr) {
	const text = stderr.trim();
	return text.split('\n').find(line => /error/.test(line)) ?? text;
}

/**
 * Returns the path of RSSimulatorCamera.dylib, building it when the folder for this key has none. `run(file, args)` is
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
		throw new Error('Xcode with the iOS Simulator SDK is not installed or not selected.');
	}
	const key = await cacheKey({ files, xcodeBuild: version.stdout.trim(), sdkVersion: sdkVersion.stdout.trim() });
	const dir = path.join(storageDir, 'kit', key);
	const dylib = path.join(dir, PRODUCT);
	if (fs.existsSync(dylib)) {
		return dylib;
	}
	const scratch = `${dir}.tmp-${process.pid}`;
	await fs.promises.mkdir(scratch, { recursive: true });
	try {
		const out = path.join(scratch, PRODUCT);
		const build = await run('xcrun', compileArgs({ sdk: sdkPath.stdout.trim(), files, out }), { signal });
		if (build.code !== 0) {
			throw new Error(`The simulator camera library did not compile: ${firstError(build.stderr)}`);
		}
		const sign = await run('codesign', ['-f', '-s', '-', out], { signal });
		if (sign.code !== 0) {
			throw new Error(`The simulator camera library could not be signed: ${sign.stderr.trim()}`);
		}
		await fs.promises.rename(scratch, dir).catch(error => {
			// A second window built the same key first.
			if (!fs.existsSync(dylib)) throw error;
		});
	} finally {
		await fs.promises.rm(scratch, { recursive: true, force: true });
	}
	return dylib;
}

module.exports = { ARCHS, DEPLOYMENT, PRODUCT, sources, cacheKey, compileArgs, ensureKit };
