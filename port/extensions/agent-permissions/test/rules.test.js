'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseRule, commandMatches, covers, words, mayNeverMatch, opens } = require('../lib/rules');

const rule = parseRule;

test('wildcards follow the documented Bash semantics', () => {
	assert.ok(commandMatches('npm run build', 'npm run build'));
	assert.ok(!commandMatches('npm run build', 'npm run build --watch'));
	// A space before the trailing star is a word boundary, and the bare command matches too.
	assert.ok(commandMatches('ls *', 'ls -la'));
	assert.ok(commandMatches('ls *', 'ls'));
	assert.ok(!commandMatches('ls *', 'lsof'));
	assert.ok(commandMatches('ls*', 'lsof'));
	assert.ok(commandMatches('git:*', 'git push'));
	assert.ok(!commandMatches('git:*', 'gitk'));
	assert.ok(commandMatches('git * main', 'git push origin main'));
	assert.ok(!commandMatches('git * main', 'git push origin dev'));
});

test('a pattern of many stars does not backtrack', () => {
	assert.ok(!commandMatches(`${'a*'.repeat(40)}b`, 'a'.repeat(5000)));
});

test('coverage between rules', () => {
	assert.ok(covers(rule('Bash'), rule('Bash(git push *)')));
	assert.ok(covers(rule('Bash(*)'), rule('Bash(git push)')));
	assert.ok(covers(rule('Bash(git *)'), rule('Bash(git push:*)')));
	assert.ok(!covers(rule('Bash(git push *)'), rule('Bash(git *)')));
	assert.ok(!covers(rule('Bash(git *)'), rule('Read(git)')));
	assert.ok(covers(rule('mcp__db'), rule('mcp__db__query')));
	assert.ok(covers(rule('mcp__db__*'), rule('mcp__db__query')));
	assert.ok(!covers(rule('mcp__db__query'), rule('mcp__db')));
	assert.ok(covers(rule('Read(src/**)'), rule('Read(src/a/b.js)')));
});

test('plain words', () => {
	const say = text => words(rule(text));
	assert.strictEqual(say('Bash'), 'Any shell command');
	assert.strictEqual(say('Bash(git push:*)'), 'Any git push');
	assert.strictEqual(say('Bash(npm run *)'), 'Any command starting with npm run');
	assert.strictEqual(say('Bash(make)'), 'The command make');
	assert.strictEqual(say('Edit(**)'), 'Edit files anywhere in this project');
	assert.strictEqual(say('Edit'), 'Edit any file');
	assert.strictEqual(say('WebFetch(domain:docs.example.com)'), 'Fetch pages from docs.example.com');
	assert.strictEqual(say('mcp__db__query'), 'The query tool of the db MCP server');
});

test('rules that may never match, and ones that do', () => {
	for (const text of ['bash(ls)', 'Bash(git:* push)', 'mcp__db__query(x)', 'WebFetch(https://example.com)', 'Write(src/**)', 'Bash(ls']) {
		assert.ok(mayNeverMatch(rule(text), 'allow'), text);
	}
	assert.ok(mayNeverMatch(rule('mcp__*'), 'allow'));
	for (const text of ['Bash(git push:*)', 'Write', 'Edit(src/**)', 'mcp__db__*', 'WebFetch(domain:example.com)', 'Bash(echo "(a)")', 'WebSearch']) {
		assert.ok(!mayNeverMatch(rule(text), 'allow'), text);
	}
	assert.ok(!mayNeverMatch(rule('mcp__*'), 'deny'));
});

test('wildcards that open arbitrary execution, with counterexamples', () => {
	const kind = text => opens(rule(text))?.id;
	const open = {
		'Bash': 'any', 'Bash(*)': 'any', 'Bash(python3 *)': 'interpreter', 'Bash(node -e *)': 'interpreter', 'Bash(bash:*)': 'interpreter',
		'Bash(npx *)': 'runner', 'Bash(uvx:*)': 'runner', 'Bash(git *)': 'git', 'Bash(git -c *)': 'git', 'Bash(git config *)': 'git',
		'Bash(find *)': 'find', 'Bash(find . -name *)': 'find', 'Bash(ssh *)': 'ssh', 'Bash(curl *)': 'download', 'Bash(sudo *)': 'wrapper', 'Bash(docker run *)': 'container',
	};
	for (const [text, id] of Object.entries(open)) {
		assert.strictEqual(kind(text), id, text);
	}
	for (const text of ['Bash(python3 -m pytest *)', 'Bash(node build.js)', 'Bash(npx prettier *)', 'Bash(git status *)', 'Bash(git push:*)', 'Bash(ssh build-box uptime)',
		'Bash(npm run *)', 'Bash(curl https://example.com/health)', 'Read(**)', 'Bash(findmnt *)']) {
		assert.strictEqual(kind(text), undefined, text);
	}
});
