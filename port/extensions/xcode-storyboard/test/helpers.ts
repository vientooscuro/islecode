import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll } from 'bun:test';

// bun test (1.4.5) sometimes never reports the exit of the first child it spawns; spend that first child.
export function warmUp() {
	beforeAll(async () => {
		const child = require('node:child_process').spawn('/usr/bin/true');
		await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
	});
}

export const hasIbtool = process.platform === 'darwin' && require('node:fs').existsSync('/usr/bin/xcrun') && !process.env.RSCODE_SKIP_IBTOOL;

export function scratch() {
	const dir = mkdtempSync(join(tmpdir(), 'rsc-sb-'));
	return { dir, write: (name: string, text: string) => (writeFileSync(join(dir, name), text), join(dir, name)), remove: () => rmSync(dir, { recursive: true, force: true }) };
}
