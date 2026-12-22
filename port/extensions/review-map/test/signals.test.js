'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { one, ids } = require('./helpers');

const added = (path, ...lines) => ids(one(path, lines.map(line => `+${line}`)));
const removed = (path, ...lines) => ids(one(path, lines.map(line => `-${line}`)));

test('authentication and permission code, by path and by identifier', () => {
	assert.deepStrictEqual(added('src/auth/token.js', 'const a = 1;'), ['auth']);
	assert.deepStrictEqual(added('src/user.js', 'if (!user.isAdmin) return;'), ['auth']);
	assert.deepStrictEqual(added('api/views.py', 'require_login(request)'), ['auth']);
	assert.deepStrictEqual(removed('src/user.ts', '  if (!hasPermission(user, doc)) throw new Error();'), ['auth']);
});

test('the word password in a comment, a string or a test name raises nothing', () => {
	assert.deepStrictEqual(added('src/form.js', '// the password field is below', 'const label = "Forgot password?";', '/* auth permissions */'), []);
	assert.deepStrictEqual(added('tool.py', 'x = 1  # password', '"""Checks authorization."""'), []);
	assert.deepStrictEqual(added('test/form.test.js', "it('rejects a wrong password', () => {});"), []);
	assert.deepStrictEqual(added('docs/auth.md', 'Set the password with `isAdmin`.'), []);
	assert.deepStrictEqual(added('src/book.js', 'const author = book.author;'), []);
});

test('SQL files, migrations and statements in strings', () => {
	assert.deepStrictEqual(added('db/migrations/0002_add.py', 'x = 1'), ['sql']);
	assert.deepStrictEqual(added('schema/users.sql', 'DROP TABLE users;'), ['sql']);
	assert.deepStrictEqual(added('src/repo.js', 'db.run("DELETE FROM users WHERE id = ?", id);'), ['sql']);
	assert.deepStrictEqual(added('src/repo.js', '// DELETE FROM users', 'const hint = "Select a file from the list";'), []);
});

test('deleted tests and assertions, and skipped tests', () => {
	assert.deepStrictEqual(removed('test/a.test.js', "  assert.strictEqual(total, 3);"), ['testsRemoved']);
	assert.deepStrictEqual(ids(one('test/a.test.js', ['-x'], { status: 'D' })), ['testsRemoved']);
	assert.deepStrictEqual(added('test/a.test.js', "it.skip('adds', () => {});"), ['skipped']);
	assert.deepStrictEqual(added('tests/lib.rs', '#[ignore]'), ['skipped']);
	assert.deepStrictEqual(added('test/test_a.py', '@pytest.mark.skip(reason="slow")'), ['skipped']);
	// An assertion rewritten is not one fewer.
	assert.deepStrictEqual(ids(one('test/a.test.js', ['-  expect(a).toBe(1);', '+  expect(a).toBe(2);'])), []);
	assert.deepStrictEqual(added('test/a.test.js', "// it.skip is not used here"), []);
});

test('error handling removed or swallowed', () => {
	assert.deepStrictEqual(removed('src/a.js', '  } catch (error) {', '    log(error);'), ['errors']);
	assert.deepStrictEqual(added('src/a.js', 'load().catch(() => {});'), ['errors']);
	assert.deepStrictEqual(added('src/a.js', 'try { x(); } catch {}'), ['errors']);
	assert.deepStrictEqual(added('src/a.js', '} catch (e) {', '}'), ['errors']);
	assert.deepStrictEqual(added('a.py', 'except ValueError:', '    pass'), ['errors']);
	assert.deepStrictEqual(added('src/a.js', '} catch (error) {', '  report(error);', '}'), []);
});

test('new network and process calls, not the ones that were there', () => {
	assert.deepStrictEqual(added('src/a.js', 'const r = await fetch(url);'), ['network']);
	assert.deepStrictEqual(added('src/a.js', "const { execFile } = require('child_process');"), ['process']);
	assert.deepStrictEqual(added('a.py', 'subprocess.run(["ls"])'), ['process']);
	assert.deepStrictEqual(added('src/main.rs', 'let out = Command::new("git");'), ['process']);
	assert.deepStrictEqual(added('scripts/get.sh', 'curl -sSf "$URL"'), ['network']);
	assert.deepStrictEqual(ids(one('src/a.js', ['-const r = await fetch(url);', '+const r = await fetch(url, options);'])), []);
	assert.deepStrictEqual(added('src/a.js', 'const m = pattern.exec(line);', '// fetch(url)', 'const s = "fetch(url)";'), []);
});

test('unsafe and eval, secrets, CI, API and concurrency', () => {
	assert.deepStrictEqual(added('src/a.rs', 'unsafe { ptr.read() }'), ['unsafe']);
	assert.deepStrictEqual(added('src/a.js', 'eval(source);'), ['unsafe']);
	assert.deepStrictEqual(added('src/a.js', 'model.eval(x);'), []);
	assert.deepStrictEqual(added('src/config.js', `const key = "AKIA${'A'.repeat(16)}";`), ['secret']);
	assert.deepStrictEqual(added('src/config.js', 'const apiKey = "q8Zr2mXv91LkTt";'), ['secret']);
	assert.deepStrictEqual(added('src/config.js', 'const apiKey = "your_api_key_here";', 'const token = process.env.TOKEN;'), []);
	assert.deepStrictEqual(added('.env', 'A=1'), ['secret']);
	assert.deepStrictEqual(added('.env.example', 'A=1'), []);
	assert.deepStrictEqual(added('.github/workflows/ci.yml', '      run: make'), ['deploy']);
	assert.deepStrictEqual(added('Dockerfile', 'RUN make'), ['deploy']);
	assert.deepStrictEqual(added('api/user.proto', 'int32 id = 1;'), ['api']);
	assert.deepStrictEqual(removed('src/a.ts', 'export function load(id: string) {'), ['api']);
	assert.deepStrictEqual(added('src/a.ts', 'export function more() {}'), []);
	assert.deepStrictEqual(added('src/a.go', 'var mu sync.Mutex'), ['concurrency']);
});

test('a large function changed without a test change', () => {
	const body = Array.from({ length: 45 }, (_, i) => `+  total += ${i};`);
	const lines = [' function sum() {', ...body, ' }'];
	assert.deepStrictEqual(ids(one('src/sum.js', lines)), ['untested']);
	const { run } = require('./helpers');
	assert.deepStrictEqual(ids(run([['src/sum.js', lines], ['test/sum.test.js', ['+assert.ok(sum());']]]).get('src/sum.js')), []);
});
