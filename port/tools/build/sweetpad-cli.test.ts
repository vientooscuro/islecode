import { expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

/** An extension folder with the CLI at `<tmp>/<app>`, and its lookup with `state` as the XDG state home. */
function install(tmp: string, app: string) {
	const extension = join(tmp, app);
	mkdirSync(join(extension, 'out'), { recursive: true });
	mkdirSync(join(extension, 'cli'));
	cpSync(join(import.meta.dir, 'sweetpad-cli.js'), join(extension, 'out/sweetpad-cli.js'));
	writeFileSync(join(extension, 'cli/sweetpad'), '', { mode: 0o755 });
	return { extension, cli: join(extension, 'cli/sweetpad'), find: require(join(extension, 'out/sweetpad-cli.js')) as (configured?: string, state?: string) => string | undefined };
}

test('the bundled CLI is named by a link in the state folder, which follows the app', () => {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-cli-')));
	const state = join(tmp, 'state');
	const launcher = join(state, 'sweetpad/rscode/sweetpad');
	const first = install(tmp, 'first');
	expect(first.find(undefined, state)).toBe(launcher);
	expect(readlinkSync(launcher)).toBe(first.cli);
	expect(first.find(undefined, state)).toBe(launcher);

	// The app moved: the link dangles until the next lookup, and its path stays.
	renameSync(first.extension, join(tmp, 'gone'));
	expect(existsSync(launcher)).toBe(false);
	const second = install(tmp, 'second');
	expect(second.find(undefined, state)).toBe(launcher);
	expect(readlinkSync(launcher)).toBe(second.cli);
	expect(readdirSync(join(state, 'sweetpad/rscode'))).toEqual(['sweetpad']);

	// An update brings the launcher: the link leads there.
	writeFileSync(join(second.extension, 'cli/launch'), '', { mode: 0o755 });
	expect(second.find(undefined, state)).toBe(launcher);
	expect(readlinkSync(launcher)).toBe(join(second.extension, 'cli/launch'));
	rmSync(tmp, { recursive: true, force: true });
});

test('a configured CLI wins, and a path that does not run falls back to the bundled one', () => {
	const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-cli-')));
	const state = join(tmp, 'state');
	const { find, cli } = install(tmp, 'app');
	const own = join(tmp, 'own');
	writeFileSync(own, '', { mode: 0o755 });
	expect(find(own, state)).toBe(own);
	expect(existsSync(state)).toBe(false);
	expect(find(join(tmp, 'missing'), state)).toBe(join(state, 'sweetpad/rscode/sweetpad'));
	// A state folder that cannot be written: the CLI itself.
	rmSync(state, { recursive: true });
	writeFileSync(state, '');
	expect(find(undefined, state)).toBe(cli);
	chmodSync(cli, 0o644);
	expect(find(undefined, state)).toBeUndefined();
	rmSync(tmp, { recursive: true, force: true });
});
