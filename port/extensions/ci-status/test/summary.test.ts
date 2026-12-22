import { expect, test } from 'bun:test';

const { failureSummary, reproduceCommand } = require('../lib/summary');
const { stepFolds } = require('../lib/logs');

const workflow = `name: CI
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Unit tests
        run: cargo test --workspace
      - run: npm run lint
        working-directory: ./web
      - name: Block
        run: |
          make build
          make check
      - name: Secret
        run: deploy --token \${{ secrets.TOKEN }}
      - name: Env
        run: deploy "$API_TOKEN"
`;

test('a plain run: is the command, one with expressions or secrets is not', () => {
	expect(reproduceCommand(workflow, 'Unit tests')).toBe('cargo test --workspace');
	expect(reproduceCommand(workflow, 'Run npm run lint')).toBe('cd web\nnpm run lint');
	expect(reproduceCommand(workflow, 'Block')).toBe('make build\nmake check');
	expect(['Secret', 'Env', 'Missing'].map(name => reproduceCommand(workflow, name))).toEqual([undefined, undefined, undefined]);
	expect(reproduceCommand(`defaults:\n  run:\n    working-directory: x\n${workflow}`, 'Unit tests')).toBeUndefined();
});

test('the summary escapes and fences what the log said, and links the file at the commit', () => {
	const text = failureSummary({
		repo: { host: 'github.com', owner: 'example-org', name: 'widgets' },
		run: { workflow: 'CI', number: 3, branch: 'x', sha: 'a'.repeat(40), title: '[click](http://evil) @someone', url: 'https://github.com/example-org/widgets/actions/runs/1' },
		jobs: [{ job: { name: 'build <img>' }, analysis: { label: 'also fails on main', step: 'Run make', exitCode: 2, tail: [], causes: [{ kind: 'compile', message: 'bad ``` fence', line: 4, location: { repoPath: 'src/a b.rs' } }], command: 'make' } }],
	});
	expect(text).toContain('\\[click\\](http://evil) @\u200bsomeone');
	expect(text).toContain('### Job: build \\<img\\> (also fails on main)');
	expect(text).toContain('Failed step: Run make, exit code 2');
	expect(text).toContain('````\nbad ``` fence\n````');
	expect(text).toContain(`[src/a b.rs:4](https://github.com/example-org/widgets/blob/${'a'.repeat(40)}/src/a%20b.rs#L4)`);
	expect(text).toContain('Reproduce locally:\n```sh\nmake\n```');
});

test('a full log folds by step', () => {
	expect(stepFolds(['=== a \u203a one ===', 'x', 'y', '', '=== a \u203a two ===', 'z', ''])).toEqual([{ start: 0, end: 2 }, { start: 4, end: 5 }]);
	expect(stepFolds(['\u25b8 Run make', 'x', '\u25b8 Run test', 'y'])).toEqual([{ start: 0, end: 1 }, { start: 2, end: 3 }]);
});
