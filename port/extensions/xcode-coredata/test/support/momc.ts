// Core Data's own reading of a model: momc compiles it, a small Swift program loads the .mom and prints it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const haveXcode = process.platform === 'darwin' && spawnSync('xcrun', ['--find', 'momc']).status === 0;
const root = resolve(import.meta.dir, '../../../../../native/target/scratch');
const dumpBinary = join(root, 'coredata-dump');

export function dumpTool(): string {
	if (!existsSync(dumpBinary)) {
		mkdirSync(root, { recursive: true });
		const result = spawnSync('xcrun', ['swiftc', '-O', join(import.meta.dir, 'dump.swift'), '-o', dumpBinary], { encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`swiftc failed: ${result.stderr}`);
	}
	return dumpBinary;
}

/** Compile a model folder (an .xcdatamodeld, or an .xcdatamodel) and return what Core Data reads, per version. */
export function compileAndDump(modelPath: string, extra: string[] = []): { errors: string; dumps: Record<string, string> } {
	mkdirSync(root, { recursive: true });
	const out = mkdtempSync(join(root, 'momc-'));
	try {
		const result = spawnSync('xcrun', ['momc', ...extra, modelPath, join(out, 'out.momd')], { encoding: 'utf8' });
		const errors = (result.stdout + result.stderr).split('\n').filter(line => /error:/.test(line)).join('\n');
		const dumps: Record<string, string> = {};
		if (result.status === 0) {
			const folder = modelPath.endsWith('.xcdatamodeld') ? join(out, 'out.momd') : out;
			for (const name of readdirSync(folder).filter(file => file.endsWith('.mom'))) {
				const run = spawnSync(dumpTool(), [join(folder, name)], { encoding: 'utf8' });
				dumps[name.replace(/\.mom$/, '')] = run.stdout.trimEnd();
			}
		}
		return { errors, dumps };
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}

export function writeModel(dir: string, name: string, files: Record<string, string>): string {
	const folder = join(dir, `${name}.xcdatamodeld`);
	for (const [file, text] of Object.entries(files)) {
		const full = join(folder, file);
		mkdirSync(join(full, '..'), { recursive: true });
		writeFileSync(full, text);
	}
	return folder;
}

/** What `momc --action generate` writes for a model whose entities are all Class Definition: file name to text. */
export function momcGenerate(modelPath: string): Record<string, string> {
	mkdirSync(root, { recursive: true });
	const out = mkdtempSync(join(root, 'gen-'));
	try {
		const result = spawnSync('xcrun', ['momc', '--action', 'generate', modelPath, out], { encoding: 'utf8' });
		if (result.status !== 0) throw new Error(`momc generate failed: ${result.stdout}${result.stderr}`);
		return Object.fromEntries(readdirSync(out).map(file => [file, readFileSync(join(out, file), 'utf8')]));
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}

const checkBinary = join(root, 'coredata-migrate-check');

/** Ask Core Data itself whether the lightweight migration from one compiled model to another works. */
export function migrationCheck(from: string, to: string): { result: string; data: string; message: string } {
	if (!existsSync(checkBinary)) {
		mkdirSync(root, { recursive: true });
		const built = spawnSync('xcrun', ['swiftc', '-O', join(import.meta.dir, '../../lib/migrate-check.swift'), '-o', checkBinary], { encoding: 'utf8' });
		if (built.status !== 0) throw new Error(`swiftc failed: ${built.stderr}`);
	}
	const run = spawnSync(checkBinary, [from, to], { encoding: 'utf8' });
	const fields = Object.fromEntries(run.stdout.split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));
	return { result: fields.result ?? 'error', data: fields.data ?? '', message: fields.message ?? '' };
}

/** Compile one `contents` text to a .mom path (in a scratch folder the caller removes). */
export function compileContents(dir: string, name: string, text: string): string {
	const folder = writeModel(dir, name, { [`${name}.xcdatamodel/contents`]: text });
	const out = join(dir, `${name}.momd`);
	const result = spawnSync('xcrun', ['momc', folder, out], { encoding: 'utf8' });
	if (result.status !== 0) throw new Error(`momc failed: ${result.stdout}${result.stderr}`);
	return join(out, `${name}.mom`);
}
