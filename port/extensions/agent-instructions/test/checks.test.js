'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { scratch } = require('./fixture');
const { buildModel } = require('../lib/model');
const { check } = require('../lib/checks');
const { manifests, commandReferences } = require('../lib/commands');
const { citations } = require('../lib/paths');
const { parse } = require('../lib/markdown');
const git = require('../lib/git');
const { globMatch } = require('../lib/glob');
const { estimate } = require('../lib/tokens');

async function run(files, options = {}) {
	const space = scratch(files);
	const model = await buildModel(space.root, { home: space.home, env: {} });
	const found = await check({ ...model, exists: rel => fs.existsSync(path.join(space.root, rel)) }, { manifests: await manifests(space.root, model.names), env: {}, ...options });
	space.remove();
	return found;
}
const short = found => found.map(item => `${item.file}:${item.line + 1} ${item.code}`);

test('placeholders, URLs, examples and other fences cite nothing', () => {
	const doc = parse([
		'Put it in `src/<name>.ts`, `path/to/file`, `src/*.rs` or `https://a.example/x.md`.',
		'For example `src/nothing.ts`. Never write `docs/specs/`. Use e.g. `lib/x.js`.',
		'```ts', 'import x from "`src/gone.ts`";', '```',
		'[web](https://host/x) [top](#anchor)',
	].join('\n'));
	assert.deepEqual(citations(doc), []);
});

test('a missing path is reported with the nearest one', async () => {
	const found = await run({
		'AGENTS.md': 'Read `src/mian.ts`, `src/main.ts::run`, `main/x`, `origin/main` and [guide](docs/gone.md).\nThe `lib/deep.ts` helper.\n',
		'src/main.ts': '',
		'crates/app/lib/deep.ts': '',
		'docs/other.md': '',
	});
	assert.deepEqual(short(found), ['AGENTS.md:1 path', 'AGENTS.md:1 path']);
	assert.equal(found[0].fix.text, 'src/main.ts');
});

test('a Git rename is suggested and ignored output is left alone', async t => {
	const space = scratch({ 'AGENTS.md': 'Run `./tools/old.sh`. The binary is `out/app.bin`.\n', 'tools/old.sh': 'echo a long enough line to be found again\n', '.gitignore': 'out/\n' });
	t.after(space.remove);
	const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: space.root, stdio: 'ignore' });
	g('init');
	fs.mkdirSync(path.join(space.root, 'out'));
	g('add', '.');
	g('commit', '-m', 'a');
	fs.mkdirSync(path.join(space.root, 'scripts'));
	g('mv', 'tools/old.sh', 'scripts/new.sh');
	g('commit', '-m', 'b');
	fs.rmSync(path.join(space.root, 'out'), { recursive: true });
	const model = await buildModel(space.root, { home: space.home, env: {} });
	const found = await check(model, { manifests: await manifests(space.root, model.names), renames: () => git.renames(space.root), ignored: paths => git.ignored(space.root, paths) });
	assert.equal(found.length, 1);
	assert.equal(found[0].fix.text, './scripts/new.sh');
});

test('commands are checked against every manifest', async () => {
	const found = await run({
		'AGENTS.md': [
			'Run `npm run tset`, `npm run build`, `make chek`, `just lint`, `cargo gc test`, `cargo ci` and `cargo build`.',
			'```sh', '$ cd web && npm run nothing', 'npm run nothing', '```',
			'Or `npm --prefix web run other` and `yarn install`.',
		].join('\n'),
		'package.json': '{"scripts":{"test":"x"}}',
		'web/package.json': '{"scripts":{"build":"x"}}',
		'Makefile': 'check:\n\techo\n',
		'justfile': 'lint:\n  echo\n',
		'.cargo/config.toml': '[alias]\ngc = "run -p gc"\n',
	});
	assert.deepEqual(found.map(item => item.message.match(/"(.*)"/)[1]), ['tset', 'chek', 'ci']);
	assert.equal(found[1].fix.text, 'check');
	assert.equal(commandReferences(parse('`bun tools/x.ts --all`'))[0].name, 'tools/x.ts');
});

test('imports, frontmatter, duplicates, size and secrets', async () => {
	const paragraph = 'Every change keeps the tests of its module green and says in the report which of them ran and what they printed at the end.';
	const found = await run({
		'CLAUDE.md': `@a.md\n@gone.md\n@types/node\n\n${paragraph}\n`,
		'a.md': `@CLAUDE.md\n\n${paragraph}\n`,
		'.claude/skills/x/SKILL.md': '---\nname: x\nalowed-tools: Read\n---\nBody\n',
		'.cursor/rules/r.mdc': 'No frontmatter.\n',
		'.github/copilot-instructions.md': `Token ghp_${'aB3'.repeat(12)} here.\n${'word '.repeat(2000)}\n`,
	}, { largeFileTokens: 1000 });
	const codes = short(found);
	for (const expected of ['CLAUDE.md:2 import', 'a.md:1 import-cycle', '.claude/skills/x/SKILL.md:1 description', '.claude/skills/x/SKILL.md:3 frontmatter-key', '.cursor/rules/r.mdc:1 manual-rule',
		'.github/copilot-instructions.md:1 secret', '.github/copilot-instructions.md:1 large']) {
		assert.ok(codes.includes(expected), `${expected} in ${codes.join('; ')}`);
	}
	assert.ok(codes.some(code => code.endsWith('duplicate')));
	assert.ok(!found.some(item => item.message.includes('ghp_') || item.message.includes('types/node')));
});

test('manifests are read only as regular files of the workspace', async t => {
	const space = scratch({ 'web/.keep': '', 'Makefile': { link: '../home/Makefile' } }, { 'Makefile': 'outside:\n' });
	t.after(space.remove);
	if (process.platform !== 'win32') {
		execFileSync('mkfifo', [path.join(space.root, 'package.json')]);
	}
	const found = await manifests(space.root, ['Makefile', 'package.json']);
	assert.deepEqual([found.make.size, found.has], [0, {}]);
});

test('globs match as before and a hostile one is cheap', () => {
	for (const [glob, file, expected] of [
		['src/**/*.ts', 'src/a.ts', true], ['src/**/*.ts', 'src/a/b/c.ts', true], ['src/**', 'src', false], ['src/**', 'src/a/b', true],
		['**/*.{ts,tsx}', 'a/b.tsx', true], ['*.ts', 'a/b.ts', false], ['src/**.ts', 'src/a/b.ts', true], ['a/[!b]?.md', 'a/cd.md', true], ['a/[!b]?.md', 'a/bd.md', false],
	]) {
		assert.equal(globMatch(glob, file), expected, `${glob} on ${file}`);
	}
	const started = Date.now();
	assert.equal(globMatch(`${'*a'.repeat(30)}b`, 'a'.repeat(4000)), false);
	assert.equal(globMatch(`${'**/a/'.repeat(15)}b`, 'a/'.repeat(500)), false);
	assert.equal(globMatch('{a,b}'.repeat(20), 'a'), false);
	assert.ok(Date.now() - started < 2000);
});

test('git runs no program a repository names', async t => {
	const space = scratch({ 'a.txt': 'a long enough line to be found again\n', '.gitattributes': '* diff=x filter=x\n' });
	t.after(space.remove);
	const marker = path.join(space.base, 'ran');
	const trap = path.join(space.base, 'trap');
	fs.writeFileSync(trap, `#!/bin/sh\necho "$0 $*" >> '${marker}'\n`, { mode: 0o755 });
	const g = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: space.root, stdio: 'ignore' });
	g('init');
	g('add', '.');
	g('commit', '-m', 'a');
	g('mv', 'a.txt', 'b.txt');
	g('commit', '-m', 'b');
	for (const key of ['core.fsmonitor', 'core.pager', 'core.sshCommand', 'diff.external', 'diff.x.textconv', 'diff.x.command', 'filter.x.clean', 'filter.x.smudge', 'gpg.program']) {
		g('config', key, trap);
	}
	g('config', 'log.showSignature', 'true');
	assert.equal((await git.renames(space.root)).get('a.txt'), 'b.txt');
	assert.deepEqual([...await git.ignored(space.root, ['c'])], []);
	assert.ok(!fs.existsSync(marker), fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
});

test('the estimate', () => {
	assert.equal(estimate('a'.repeat(400)), 100);
	assert.equal(estimate('ж'.repeat(10)), 5);
});
