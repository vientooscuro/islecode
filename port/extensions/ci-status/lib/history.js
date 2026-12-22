'use strict';
// Did this job fail before? From the workflow's recent runs: whether the default branch fails in the same job, and
// whether the job passed on a re-run or on the same commit, which marks it likely flaky.

const MAX_RERUNS = 3;

const decided = run => run.status === 'completed' && (run.conclusion === 'success' || run.conclusion === 'failure');

/** A job that failed in one attempt and passed in a later one. */
function passedOnRerun(jobs, name) {
	const attempts = jobs.filter(job => job.name === name).sort((a, b) => a.attempt - b.attempt);
	const failed = attempts.find(job => job.state === 'failure');
	return Boolean(failed) && attempts.some(job => job.attempt > failed.attempt && job.conclusion === 'success');
}

const passed = (jobs, name) => jobs.some(job => job.name === name && job.conclusion === 'success');

/**
 * `runs(branch?)` gives the workflow's latest runs, `jobs(run)` the jobs of every attempt of one. Resolves
 * `{ onDefault: 'fails' | 'passes' | undefined, flaky: 'rerun' | 'commit' | undefined, branch }`.
 */
async function verdict({ run, job, defaultBranch, runs, jobs }) {
	const recent = await runs();
	const result = { onDefault: undefined, flaky: undefined, branch: defaultBranch };

	const sameCommit = recent.find(item => item.id !== run.id && item.sha === run.sha && item.conclusion === 'success');
	if (sameCommit && passed(await jobs(sameCommit), job.name)) {
		result.flaky = 'commit';
	}
	const rerun = recent.filter(item => item.attempt > 1 && item.conclusion === 'success').slice(0, MAX_RERUNS);
	for (const item of rerun) {
		if (result.flaky) {
			break;
		}
		if (passedOnRerun(await jobs(item), job.name)) {
			result.flaky = 'rerun';
		}
	}

	if (defaultBranch && run.branch !== defaultBranch) {
		// Pull request runs of a branch named like the default one, from a fork, are not the default branch.
		const onDefault = items => items.find(item => item.branch === defaultBranch && item.event !== 'pull_request' && decided(item));
		const latest = onDefault(recent) ?? onDefault(await runs(defaultBranch));
		if (latest?.conclusion === 'success') {
			result.onDefault = 'passes';
		} else if (latest) {
			const failed = (await jobs(latest)).filter(item => item.name === job.name).sort((a, b) => b.attempt - a.attempt)[0];
			result.onDefault = failed?.state === 'failure' ? 'fails' : failed?.conclusion === 'success' ? 'passes' : undefined;
		}
	}
	return result;
}

/** What a row says of the verdict. */
function verdictLabel(value) {
	const parts = [];
	if (value?.onDefault === 'fails') {
		parts.push(`also fails on ${value.branch}`);
	}
	if (value?.flaky) {
		parts.push(value.flaky === 'rerun' ? 'passed on rerun' : 'passed on this commit');
	}
	if (!parts.length && value?.onDefault === 'passes') {
		parts.push(`new, passes on ${value.branch}`);
	}
	return parts.join(', ');
}

module.exports = { verdict, verdictLabel, passedOnRerun };
