'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { removeRule, replaceRule, tightenings } = require('../lib/edit');
const { parseRule, covers } = require('../lib/rules');

const settings = `{
  // mine
  "model": "x",
  "permissions": {
    "allow": [
      "Bash(git *)", // why
      "Read",
      "Bash(git *)"
    ],
    "deny": ["Bash(git *)"]
  }
}
`;

test('removing a rule touches its own lines only, and never a deny rule', () => {
	assert.strictEqual(removeRule(settings, 'Bash(git *)'), settings.replace('      "Bash(git *)", // why\n', '').replace('"Read",\n      "Bash(git *)"\n', '"Read"\n'));
	assert.strictEqual(removeRule(settings, 'Read'), settings.replace('      "Read",\n', ''));
	assert.strictEqual(removeRule(settings, 'Missing'), undefined);
});

test('a one line list stays on one line', () => {
	assert.strictEqual(removeRule('{"permissions":{"allow":["a", "b", "c"]}}', 'b'), '{"permissions":{"allow":["a", "c"]}}');
});

test('replacing puts the narrower rules where the wide one was', () => {
	const after = replaceRule(settings, 'Bash(git *)', ['Bash(git status *)', 'Bash(git diff *)']);
	assert.strictEqual(after, settings
		.replace('      "Bash(git *)", // why\n', '      "Bash(git status *)",\n      "Bash(git diff *)", // why\n')
		.replace('"Read",\n      "Bash(git *)"\n', '"Read"\n'));
});

test('every offered rule is narrower than the one it replaces', () => {
	for (const text of ['Bash(git *)', 'Bash(git:*)', 'Bash(npm *)', 'Bash(docker *)', 'Bash(*)', 'Bash', 'Bash(python3 *)']) {
		const offered = tightenings(parseRule(text));
		assert.ok(offered.length, text);
		for (const narrow of offered) {
			assert.ok(covers(parseRule(text), parseRule(narrow)), `${narrow} within ${text}`);
			assert.ok(!covers(parseRule(narrow), parseRule(text)), `${narrow} is not ${text}`);
		}
	}
	assert.deepStrictEqual(tightenings(parseRule('Bash(git status *)')), []);
});
