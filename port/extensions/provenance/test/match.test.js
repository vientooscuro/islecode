'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EXACT, LIKELY, isTrivial, lineCounts, matchBlock, better } = require('../lib/match');
const { codexEdits, patchFiles, personText, claudeEdits } = require('../lib/records');
const { cardBody, escape, resumeCommand } = require('../lib/card');
const { parseBlame } = require('../lib/git');

const block = text => ({ lines: text, added: text.map(() => true) });
const match = (file, i, lines) => matchBlock(file, i, block(lines), lineCounts(file))?.confidence;

test('a line with its neighbour is exact, alone and short it is only likely', () => {
	const file = ['const total = sum(items);', 'const tax = total * rate;'];
	assert.strictEqual(match(file, 1, file), EXACT);
	assert.strictEqual(match(file, 1, [file[1]]), LIKELY);
});

test('a trivial line never claims exactness and needs two neighbours', () => {
	for (const line of ['}', '  });', "import os", "const fs = require('fs');", 'return;']) {
		assert.ok(isTrivial(line), line);
	}
	const file = ['const total = sum(items);', '}', 'const tax = total * rate;'];
	assert.strictEqual(match(file, 1, file), LIKELY);
	assert.strictEqual(match(file, 1, ['}']), undefined);
});

test('reindented lines are likely, carried lines are not authored', () => {
	const file = ['\t\tconst total = sum(items);', '\t\tconst tax = total * rate;'];
	assert.strictEqual(match(file, 1, ['const total = sum(items);', 'const tax = total * rate;']), undefined);
	assert.strictEqual(match(file, 1, [file[0], '  const tax = total * rate;']), LIKELY);
	assert.strictEqual(matchBlock(file, 1, { lines: file, added: [true, false] }, lineCounts(file)), undefined);
});

test('later edits win among equally certain ones', () => {
	assert.ok(better({ confidence: LIKELY, time: 2 }, { confidence: LIKELY, time: 1 }));
	assert.ok(!better({ confidence: LIKELY, time: 2 }, { confidence: EXACT, time: 1 }));
});

test('Codex changes and old apply_patch envelopes', () => {
	const [edit] = codexEdits({ payload: { type: 'item_completed', item: { type: 'FileChange', id: 'c', changes: { '/r/a': { type: 'update', move_path: '/r/b', unified_diff: '@@ -1 +1,2 @@\n one\n+two\n' } } } } });
	assert.deepStrictEqual([edit.file, edit.blocks[0].lines, edit.blocks[0].added], ['/r/b', ['one', 'two'], [false, true]]);
	const files = patchFiles('*** Begin Patch\n*** Update File: a.js\n@@\n context\n-old\n+new\n*** Add File: b.js\n+fresh\n*** End Patch');
	assert.deepStrictEqual(files.map(file => [file.file, file.blocks[0].lines]), [['a.js', ['context', 'new']], ['b.js', ['fresh']]]);
});

test('a structured patch gives whole lines of an Edit', () => {
	const record = { message: { content: [{ type: 'tool_use', id: 't', name: 'Edit', input: { file_path: '/r/a', old_string: 'x', new_string: 'y' } }] } };
	const [edit] = claudeEdits(record, { id: 't', patch: [{ lines: [' a', '-let x = 1', '+let y = 1'] }] });
	assert.deepStrictEqual(edit.blocks[0].lines, ['a', 'let y = 1']);
});

test('only what a person wrote is a request', () => {
	assert.strictEqual(personText('<system-reminder>x</system-reminder>\nFix it'), 'Fix it');
	assert.strictEqual(personText('<task-notification>done</task-notification>'), undefined);
	assert.strictEqual(personText('<command-name>/review</command-name><command-args>the diff</command-args>'), '/review the diff');
	assert.strictEqual(personText('# Files mentioned by the user:\n a\n## My request:\n Go'), 'Go');
});

test('log text cannot add links or markup to the card', () => {
	const body = cardBody({
		match: { confidence: EXACT, time: 0, session: { provider: 'claude' } },
		turn: { request: '[run](command:workbench.action.quit) <img src=x> $(zap)', files: ['a_b.js'], model: 'm' },
		blame: {},
		relative: name => name,
		selected: 1,
	});
	assert.ok(!/(?<!\\)\]\(command/.test(body) && !/(?<!\\)<img/.test(body) && !/(?<!\\)\$\(/.test(body));
	assert.strictEqual(escape('a_b'), 'a\\_b');
	assert.strictEqual(resumeCommand({ provider: 'codex', id: 'x' }), 'codex resume x');
});

test('blame porcelain', () => {
	const sha = 'a'.repeat(40);
	const [one, two] = parseBlame(`${sha} 1 1 1\nauthor Dev\ncommitter-time 5\nfilename old.js\n\tone\n${'0'.repeat(40)} 2 2 1\n\ttwo\n`);
	assert.deepStrictEqual([one.sha, one.filename, one.committerTime, two.sha, two.line], [sha, 'old.js', 5000, undefined, 1]);
});
