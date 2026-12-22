import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** A state folder of its own for a test, and the path SweetPad 0.2.21 gives a workspace's bsp.json in it. */
export function stateFolder() {
	const before = process.env.XDG_STATE_HOME;
	const state = realpathSync(mkdtempSync(join(tmpdir(), 'sweetpad-state-')));
	process.env.XDG_STATE_HOME = state;
	return {
		config(workspace: string) {
			const path = join(state, 'sweetpad/projects', createHash('sha1').update(workspace).digest('hex').slice(0, 12), 'bsp.json');
			mkdirSync(dirname(path), { recursive: true });
			return path;
		},
		remove() {
			if (before === undefined) delete process.env.XDG_STATE_HOME;
			else process.env.XDG_STATE_HOME = before;
			rmSync(state, { recursive: true, force: true });
		},
	};
}
