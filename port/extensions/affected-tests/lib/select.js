'use strict';
// The plan of a run: what each tool runs for the change, and what the change holds that no step covers.
const fs = require('node:fs');
const repo = require('./repo');
const targets = require('./targets');

const SELECTORS = [require('./js').select, require('./python').select, require('./cargo').select, require('./go').select, targets.swift, targets.gradle, targets.maven];
const PROSE = /\.(md|mdx|markdown|rst|adoc|png|jpe?g|gif|svg)$|(^|\/)(LICENSE|NOTICE)[\w.]*$/i;

const LIMITS = 'The selection follows static imports and declared dependencies. It does not see dynamic imports, reflection, integration tests that reach the code over HTTP or a database, generated or ignored files, or files a test reads by path.';

async function plan(folder, { branch = false, signal, exec = repo.exec } = {}) {
	const root = await repo.repository(folder, signal);
	const { head, base, label } = await repo.baseOf(root, branch, signal);
	const project = {
		root,
		realRoot: fs.realpathSync(root),
		base,
		files: await repo.listFiles(root, signal),
		changed: await repo.changedFiles(root, base, signal),
		read: repo.reader(root),
		exec: (command, args, { cwd = '', env } = {}) => exec(command, args, { cwd: cwd ? `${root}/${cwd}` : root, env, signal }),
	};
	// A file the index lists but the disk no longer holds is not there to test.
	for (const file of project.changed) {
		if (file.deleted) {
			project.files.delete(file.path);
		}
	}
	const steps = [];
	const covered = new Set();
	const uncovered = [];
	for (const select of SELECTORS) {
		const result = await select(project);
		signal?.throwIfAborted();
		steps.push(...result.steps);
		result.covered.forEach(file => covered.add(file));
		uncovered.push(...result.uncovered);
	}
	// A task resolves ${...} in its arguments and folder, so a file named so could read settings or run a command.
	const runnable = steps.filter(step => ![step.cwd, ...step.argv].some(word => word.includes('${')));
	for (const step of steps.filter(step => !runnable.includes(step))) {
		uncovered.push(`${step.tool}${step.cwd ? ` in ${step.cwd}` : ''}: not run, its command holds "\${", which a task would replace`);
	}
	for (const { path: file } of project.changed) {
		if (!covered.has(file) && !PROSE.test(file) && !uncovered.some(line => line.startsWith(`${file}:`))) {
			uncovered.push(`${file}: no test tool claims it`);
		}
	}
	return { root, head, base, label, branch, changed: project.changed.length, steps: runnable, uncovered };
}

module.exports = { plan, LIMITS };
