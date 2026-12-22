'use strict';
// All checks of one folder, ordered by what blocks first.
const { declared } = require('./declared');
const { toolFindings } = require('./tools');
const { dependencyFindings } = require('./dependencies');
const { variableFindings } = require('./variables');
const { serviceFindings, readCompose } = require('./services');
const { worktreeFindings } = require('./worktree');
const { createToolchain } = require('./toolchain');
const { run, createGit } = require('./run');

const SEVERITY = { error: 0, warning: 1, info: 2 };

async function runChecks({ root, trusted, signal, env = process.env, home, runner = run, git = createGit(runner, env), toolchain = createToolchain({ env, home, runner }) }) {
	const compose = await readCompose(root);
	const context = { root, trusted, signal, env, runner, git, toolchain, compose, composeNames: compose?.services.flatMap(service => service.env) };
	const failed = [];
	// One check that fails must not hide the others.
	const guard = (name, promise) => promise.catch(error => {
		failed.push(`${name}: ${error.message}`);
		return [];
	});
	const results = await Promise.all([
		guard('tools', declared(root).then(list => toolFindings(list, context))),
		guard('worktree', worktreeFindings(context)),
		guard('dependencies', dependencyFindings(context)),
		guard('variables', variableFindings(context)),
		guard('services', serviceFindings(context)),
	]);
	const findings = results.flat().sort((a, b) => a.rank - b.rank || SEVERITY[a.severity] - SEVERITY[b.severity] || a.title.localeCompare(b.title));
	return { findings, failed };
}

module.exports = { runChecks };
