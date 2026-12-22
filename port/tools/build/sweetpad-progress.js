'use strict';
// SweetPad's two terminal executors share buildApp. Leave its command, pipes,
// cancellation and diagnostics in place, including when xcbeautify owns stdout.
const observers = new WeakMap();

module.exports = async function execute(manager, terminal, command) {
	const index = command.args.indexOf('-scheme');
	const job = index < 0 ? undefined : observers.get(manager)?.(command.args[index + 1]);
	// The API key of a run on a device. An incomplete one is refused with its own message.
	if (job?.trace?.buildArguments) command = { ...command, args: job.trace.buildArguments(command.args) };
	if (!job?.trace?.withBuildProgress) return terminal.execute(command);
	// v3 resolves the login environment once and caches it. v2 inherits the host.
	const shell = await terminal.buildExecuteEnv?.(command);
	const read = name => shell ? shell[name] : Object.hasOwn(command.env ?? {}, name) ? command.env[name] : process.env[name];
	return job.trace.withBuildProgress(command.command, read, extra => {
		if (!job.current()) throw Object.assign(new Error('Build cancelled'), { name: 'AbortError' });
		return terminal.execute({ ...command, env: { ...command.env, ...extra } });
	});
};

module.exports.observe = (manager, lookup) => {
	observers.set(manager, lookup);
	return () => {
		if (observers.get(manager) === lookup) observers.delete(manager);
	};
};
