'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parse, mentions, label } = require('../lib/parse');

const tasks = text => parse(text).tasks.map(task => [task.line, task.checked, task.text]);

test('every bullet and number holds a task', () => {
	assert.deepStrictEqual(tasks('- [ ] a\n* [x] b\n+ [X] c\n1. [ ] d\n2) [x] e\n> - [ ] f\n'), [[0, false, 'a'], [1, true, 'b'], [2, true, 'c'], [3, false, 'd'], [4, true, 'e'], [5, false, 'f']]);
});

test('what only looks like a task is not one', () => {
	assert.deepStrictEqual(tasks('[ ] a\n-[ ] b\n- [] c\n- [ ]d\n- [-] e\n- [link](x)\n'), []);
});

test('tasks in fences, comments and indented code are ignored', () => {
	assert.deepStrictEqual(tasks('```md\n- [ ] a\n```\n~~~~\n~~~\n- [ ] b\n~~~~\n<!--\n- [ ] c\n-->\n\n    - [ ] d\n\n- [ ] e\n\n  ```\n  - [ ] f\n  ```\n'), [[13, false, 'e']]);
});

test('nested tasks keep their depth and column', () => {
	const plan = parse('- [ ] a\n    - [x] b\n\t\t- [ ] c\n- [ ] d');
	assert.deepStrictEqual(plan.tasks.map(task => [task.depth, task.column, task.parent]), [[0, 3, -1], [1, 7, 0], [2, 5, 1], [0, 3, -1]]);
});

test('title, sections and front matter status', () => {
	const plan = parse('---\nstatus: "Done"\ntitle: x\n---\n# The **Plan** ##\n\n## One\n- [ ] a\n### Sub\n- [x] b\n## Two\ntext\n');
	assert.strictEqual(plan.title, 'The Plan');
	assert.strictEqual(plan.status, 'done');
	assert.deepStrictEqual(plan.sections.map(section => [section.title, section.level, section.parent, section.done, section.total]), [['The Plan', 1, -1, 1, 2], ['One', 2, 0, 1, 2], ['Sub', 3, 1, 1, 1], ['Two', 2, 0, 0, 0]]);
});

test('the body of a task ends at the next task, heading or outdent', () => {
	const plan = parse('- [ ] a\n  more `src/a.js`\n\n  - note\n- [ ] b\ntail `src/c.js`\n');
	assert.deepStrictEqual(plan.tasks.map(task => [task.line, task.end, task.files]), [[0, 4, ['src/a.js']], [4, 5, []]]);
});

test('files and commits named in backticks', () => {
	const found = mentions('Edit `src/a.js:12`, `./b.ts::run`, `README.md`, `lib/c` and `1a2b3c4`; not `npm test`, `this.value`, `../x.js`, `/etc/passwd`, `https://x/y.js`, `deadbeef`, `-v`, `**/*.js`');
	assert.deepStrictEqual(found, { files: ['src/a.js', 'b.ts', 'README.md', 'lib/c'], commits: ['1a2b3c4'] });
});

test('labels drop markup', () => {
	assert.strictEqual(label('**Step 1:** write `a.js` per [the spec](x.md)'), 'Step 1: write a.js per the spec');
});

test('a huge line of brackets and marks is parsed quickly', () => {
	const started = Date.now();
	parse(`- [ ] ${'['.repeat(200000)}\n${'> '.repeat(100000)}\n# ${'#'.repeat(100000)}x\n`);
	assert.ok(Date.now() - started < 1000);
});
