'use strict';
// Compiles a .metal file into a metallib with the user's Metal toolchain (`xcrun -sdk macosx metal`, then `metallib`;
// -fcikernel and -cikernel for a `namespace coreimage` block) and turns the compiler's output into diagnostics.
const path = require('node:path');

const SYSTEM = /\/(Metal\.xctoolchain|Xcode[^/]*\.app|CommandLineTools|MetalToolchain[^/]*)\//;
const LOCATION = /^(.+?):(\d+):(?:(\d+):)? (fatal error|error|warning|note|remark): (.*)$/;
const INCLUDED = /^In (?:file included|module '[^']+' imported) from (.+?):(\d+)(?::(\d+))?[:,]$/;
const ALSO_INCLUDED = /^\s+from (.+?):(\d+)(?::(\d+))?[:,]$/;

/** /private/var and /var are one folder on macOS; the compiler prints either. */
function samePath(file) {
	return path.normalize(file).replace(/^\/private\/(var|tmp|etc)\//, '/$1/');
}

function compileArgs({ file, out, includeDirs = [], coreImage = false, extra = [] }) {
	return ['-sdk', 'macosx', 'metal', '-c', file, '-o', out, '-fdiagnostics-absolute-paths', '-fno-color-diagnostics', ...(coreImage ? ['-fcikernel'] : []), '-I', path.dirname(file), ...includeDirs.flatMap(dir => ['-I', dir]), ...extra];
}

function linkArgs({ airs, out, coreImage = false }) {
	return ['-sdk', 'macosx', 'metallib', ...(coreImage ? ['-cikernel'] : []), ...airs, '-o', out];
}

const UNDEFINED = /Undefined symbol|undefined reference/i;

/**
 * Clang-style compiler output as diagnostics: { file, line, column (0-based), severity, message, related, includedFrom }.
 * A note goes to the error before it; an error inside the toolchain's headers moves to the first place in the user's
 * files its notes or include chain name.
 */
function parseDiagnostics(output) {
	const diagnostics = [];
	let chain = [];
	let last;
	for (const raw of String(output).split(/\r?\n/)) {
		const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
		let match = INCLUDED.exec(line) ?? ALSO_INCLUDED.exec(line);
		if (match) {
			chain.push({ file: samePath(match[1]), line: Number(match[2]) - 1, column: match[3] ? Number(match[3]) - 1 : 0 });
			continue;
		}
		match = LOCATION.exec(line);
		if (!match) {
			const bare = /^(?:metal|metallib|error): (?:fatal )?error: (.*)$|^error: (.*)$/.exec(line);
			if (bare) {
				last = { file: undefined, line: 0, column: 0, severity: 'error', message: bare[1] ?? bare[2], related: [], includedFrom: [] };
				diagnostics.push(last);
			}
			continue;
		}
		const location = { file: samePath(match[1]), line: Number(match[2]) - 1, column: match[3] ? Number(match[3]) - 1 : 0 };
		const severity = match[4] === 'fatal error' ? 'error' : match[4];
		if (severity === 'note' || severity === 'remark') {
			if (last) last.related.push({ ...location, message: match[5] });
			chain = [];
			continue;
		}
		last = { ...location, severity, message: match[5], related: [], includedFrom: chain };
		diagnostics.push(last);
		chain = [];
	}
	for (const diagnostic of diagnostics) {
		if (!diagnostic.file || !SYSTEM.test(diagnostic.file)) continue;
		const user = [...diagnostic.related, ...diagnostic.includedFrom].find(item => !SYSTEM.test(item.file));
		if (!user) continue;
		diagnostic.message = `${diagnostic.message} (in ${path.basename(diagnostic.file)}:${diagnostic.line + 1})`;
		Object.assign(diagnostic, { file: user.file, line: user.line, column: user.column });
	}
	return diagnostics;
}

/**
 * Diagnostics per file. An error in a header also marks the line of the main file that includes it, so the file the
 * user is editing shows it.
 */
function diagnosticsByFile(diagnostics, mainFile) {
	const main = samePath(mainFile);
	const byFile = new Map();
	const add = (file, item) => {
		if (!byFile.has(file)) byFile.set(file, []);
		byFile.get(file).push(item);
	};
	for (const diagnostic of diagnostics) {
		if (!diagnostic.file) {
			add(main, { ...diagnostic, file: main });
			continue;
		}
		add(diagnostic.file, diagnostic);
		if (diagnostic.file !== main && diagnostic.severity === 'error') {
			const site = diagnostic.includedFrom.find(item => item.file === main);
			if (site) add(main, { ...site, severity: 'error', message: `${path.basename(diagnostic.file)}:${diagnostic.line + 1}: ${diagnostic.message}`, related: [{ file: diagnostic.file, line: diagnostic.line, column: diagnostic.column, message: diagnostic.message }], includedFrom: [] });
		}
	}
	return byFile;
}

const IOS_ONLY = /\b(iOS|tvOS|visionOS|iphoneos)\b|unavailable|not (?:supported|available) on (?:this|the) (?:target|platform)|imageblock|raster_order_group|tile_|threadgroup_imageblock|\[\[\s*color\s*\(/i;

/** A sentence for errors that look like an iOS-only feature the macOS compile does not have. */
function platformHint(diagnostics) {
	if (!diagnostics.some(item => item.severity === 'error' && (IOS_ONLY.test(item.message) || item.related.some(note => IOS_ONLY.test(note.message))))) return undefined;
	return 'The sandbox compiles for this Mac (xcrun -sdk macosx metal). This looks like an iOS-only Metal feature: keep it out of the kernel you run here, or guard it with #if defined(__ENVIRONMENT_IPHONE_OS_VERSION_MIN_REQUIRED__).';
}

/**
 * Compiles `file` into `<scratch>/<name>.metallib`. `run(command, args, { signal })` resolves { code, stdout, stderr }.
 * When the link misses a symbol, `companions()` names other .metal files to build with it, as Xcode links every
 * .metal file of a target into one library. Resolves { ok, library, diagnostics, hint, message, linkedWith }.
 */
async function compile({ file, scratch, includeDirs, coreImage, extra, run, signal, name = 'sandbox', companions }) {
	const air = path.join(scratch, `${name}${coreImage ? '-ci' : ''}.air`);
	const library = path.join(scratch, `${name}${coreImage ? '-ci' : ''}.metallib`);
	const compiled = await run('xcrun', compileArgs({ file, out: air, includeDirs, coreImage, extra }), { signal });
	const diagnostics = parseDiagnostics(`${compiled.stderr}\n${compiled.stdout}`);
	if (compiled.code !== 0) {
		const first = diagnostics.find(item => item.severity === 'error');
		const notFound = /unable to find utility "metal"|cannot execute tool 'metal'|xcrun: error/.test(compiled.stderr);
		return {
			ok: false,
			diagnostics,
			hint: notFound ? 'Install the Metal toolchain: xcodebuild -downloadComponent MetalToolchain.' : platformHint(diagnostics),
			message: first ? `${path.basename(first.file ?? file)}:${first.line + 1}:${first.column + 1}: ${first.message}` : compiled.stderr.trim().split('\n')[0] || `metal exited with ${compiled.code}.`,
		};
	}
	const airs = [air];
	let linked = await run('xcrun', linkArgs({ airs, out: library, coreImage }), { signal });
	const linkedWith = [];
	if (linked.code !== 0 && UNDEFINED.test(linked.stderr) && companions) {
		for (const [index, other] of (await companions()).entries()) {
			const otherAir = path.join(scratch, `${name}${coreImage ? '-ci' : ''}-${index}.air`);
			const built = await run('xcrun', compileArgs({ file: other, out: otherAir, includeDirs, coreImage, extra }), { signal });
			if (signal?.aborted) return { ok: false, diagnostics, message: 'Cancelled.' };
			if (built.code === 0) {
				airs.push(otherAir);
				linkedWith.push(other);
			}
		}
		if (linkedWith.length) linked = await run('xcrun', linkArgs({ airs, out: library, coreImage }), { signal });
	}
	if (linked.code !== 0) {
		const line = linked.stderr.trim().split('\n')[0]?.replace(/^LLVM ERROR: /, '') || `exited with ${linked.code}.`;
		const hint = UNDEFINED.test(linked.stderr) ? 'A function the file calls is defined in another .metal file. The sandbox links the .metal files that sit next to the headers the file includes; add the folder of the file that defines it to rscode.metalSandbox.includePaths.' : undefined;
		return { ok: false, diagnostics, hint, message: `metallib: ${line}`, linkedWith };
	}
	return { ok: true, library, diagnostics, linkedWith };
}

module.exports = { compile, compileArgs, linkArgs, parseDiagnostics, diagnosticsByFile, platformHint, samePath };
