import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { packageRoot } = require('../lib/package-sources');
const pkg = { kind: 'resolved', location: 'https://example.org/Kit.git', identity: 'kit', version: '1.2.0' };
let root: string;
let container: string;
let source: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), 'package-sources-'));
	container = join(root, 'App.xcworkspace');
	source = join(root, 'SourcePackages');
	await mkdir(join(source, 'checkouts', 'Kit'), { recursive: true });
});
afterEach(() => rm(root, { recursive: true, force: true }));

async function state(subpath: string, checkoutState: object) {
	const entry = { packageRef: { identity: 'Kit' }, state: { checkoutState }, subpath };
	await writeFile(join(source, 'workspace-state.json'), JSON.stringify({ object: { dependencies: [entry] } }));
}

test('workspace state selects the checkout and rejects stale versions and revisions', async () => {
	const expected = join(source, 'checkouts', 'Kit-2');
	await mkdir(expected);
	await state('Kit-2', { version: '1.2.0', revision: 'abc' });
	expect(await packageRoot(pkg, container, root)).toBe(expected);
	expect(await packageRoot({ ...pkg, revision: 'def' }, container, root)).toBeUndefined();
	expect(await packageRoot({ ...pkg, version: '2.0.0' }, container, root)).toBeUndefined();
	await state('Kit-2', { branch: 'next', revision: 'def' });
	expect(await packageRoot({ ...pkg, version: 'next' }, container, root)).toBe(expected);
});

test('a direct dependency without metadata can use a SweetPad index checkout by repository name', async () => {
	await rm(source, { recursive: true });
	const expected = join(root, 'Index.noindex/SweetPad/SourcePackages/checkouts/KIT');
	await mkdir(expected, { recursive: true });
	expect(await packageRoot({ kind: 'remote', location: pkg.location }, container, root)).toBe(expected);
});

test('workspace state cannot redirect a checkout through a parent or symbolic link', async () => {
	await state('..', { version: pkg.version });
	expect(await packageRoot(pkg, container, root)).toBeUndefined();
	await symlink(root, join(source, 'checkouts', 'Link'));
	await state('Link', { version: pkg.version });
	expect(await packageRoot(pkg, container, root)).toBeUndefined();
});
