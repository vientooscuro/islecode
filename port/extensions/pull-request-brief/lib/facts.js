'use strict';
// Asks each tool for its facts through the read-only `brief` of its exports. A missing or disabled one is skipped.

const TOOLS = [
	['review', 'rscode.review-map', 'Review Map', (api, repo, options) => api.brief(repo.root, options)],
	['contract', 'rscode.api-contract', 'API Contract', (api, repo, options) => api.brief(repo.root, options)],
	['tests', 'rscode.affected-tests', 'Affected Tests', (api, repo, options) => api.brief(options)],
	['dependencies', 'rscode.dependency-guard', 'Dependency Guard', (api, repo, options) => api.brief(repo.root, options)],
	['migrations', 'rscode.migration-safety', 'Migration Safety', (api, repo, options) => api.brief(repo.root, options)],
	['conflicts', 'rscode.worktrees', 'Worktrees', (api, repo, options) => api.brief(repo.root, options)],
	['plans', 'rscode.plans', 'Plans', (api, repo, options) => api.brief(repo.root, { base: repo.base, ...options })],
];
const TIMEOUT = 90_000;

async function gather(extensions, repo, { signal, timeout = TIMEOUT, onStep = () => {} } = {}) {
	const facts = { repo, unread: [] };
	for (const [key, id, name, ask] of TOOLS) {
		signal?.throwIfAborted();
		const extension = extensions.getExtension(id);
		if (!extension) {
			continue;
		}
		onStep(name);
		const limit = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]);
		let stop;
		try {
			const late = new Promise((_, reject) => limit.addEventListener('abort', (stop = () => reject(new Error('too slow'))), { once: true }));
			const work = (async () => {
				const api = await extension.activate();
				return typeof api?.brief === 'function' ? ask(api, repo, { signal: limit }) : undefined;
			})();
			facts[key] = await Promise.race([work, late]);
		} catch {
			signal?.throwIfAborted();
			facts.unread.push(name);
		} finally {
			limit.removeEventListener('abort', stop);
		}
	}
	return facts;
}

module.exports = { gather, TOOLS };
