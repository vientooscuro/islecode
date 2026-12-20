'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { prepare } = require('./native');

async function workspace(t) {
	const root = await mkdtemp(join(tmpdir(), 'debug test '));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test('explicit program skips compilation without an editor', async () => {
	const root = __dirname;
	assert.equal(await prepare({ id: 'cpp', root, config: { program: 'bin/app' } }), join(root, 'bin/app'));
});

test('Cargo selects only launchable artifacts from the nearest package and respects cancellation', async t => {
	const root = await workspace(t);
	const dir = join(root, 'member');
	await mkdir(dir);
	await writeFile(join(dir, 'Cargo.toml'), '');
	const input = {
		root, id: 'rust', file: join(dir, 'src', 'main.rs'), config: { cargoArgs: ['--bins'] },
		async run(command, argv, cwd) {
			assert.deepEqual([command, argv, cwd], ['cargo', ['build', '--message-format=json', '--bins'], dir]);
			return ['custom-build', 'bin', 'bin'].map((kind, i) => JSON.stringify({
				reason: 'compiler-artifact', target: { kind: [kind], name: 'tool' + i }, executable: join(root, 'out', String(i))
			})).join('\n');
		},
		async pick(title, items) {
			assert.deepEqual(items.map(item => item.label), ['tool1', 'tool2']);
			return items[1];
		}
	};
	assert.equal(await prepare(input), join(root, 'out', '2'));
	assert.equal(await prepare({ ...input, pick: async () => undefined }), undefined);
});

test('standalone sources compile with symbols outside the source tree and keep argument boundaries', async t => {
	const root = await workspace(t);
	const outputDir = join(root, 'build');
	for (const [id, name, command] of [['rust', 'main file.rs', 'rustc'], ['cpp', 'main file.cpp', 'clang++']]) {
		const file = join(root, 'src', name);
		const config = { compilerArgs: ['-Lsome path'] };
		let invocation;
		const program = await prepare({ id, root, file, config, outputDir, run: async (...args) => { invocation = args; } });
		assert.ok(program.startsWith(outputDir));
		assert.equal(invocation[0], command);
		assert.ok(invocation[1].includes('-g'));
		assert.deepEqual(invocation[1].slice(-4), ['-Lsome path', file, '-o', program]);
	}
});
