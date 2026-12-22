'use strict';

const TYPE = 'rscode-project';

// The session of a Run, for Stop and Restart: it owns the build and the program. As xcode/run-adapter.js.
class RunAdapter {
	constructor(vscode, runner, session) {
		this.runner = runner;
		this.session = session;
		this.messages = new vscode.EventEmitter();
		this.onDidSendMessage = this.messages.event;
		this.controller = new AbortController();
		this.seq = 0;
	}

	send(message) {
		this.messages.fire({ seq: ++this.seq, ...message });
	}

	handleMessage(request) {
		if (request.type !== 'request') return;
		const reply = (body = {}, error) => this.send({
			type: 'response', request_seq: request.seq, command: request.command, success: !error, body,
			...(error && { message: error }),
		});
		switch (request.command) {
			case 'initialize':
				reply({ supportsRestartRequest: true });
				this.send({ type: 'event', event: 'initialized' });
				break;
			case 'launch':
				if (this.running || this.controller.signal.aborted) return reply({}, 'Run is no longer available.');
				this.running = this.launch(reply, this.session.configuration);
				break;
			case 'restart': {
				const config = request.arguments?.arguments ?? this.session.configuration;
				if (!this.running || this.controller.signal.aborted || config.type !== TYPE || config.noDebug !== true) {
					return reply({}, 'Run cannot restart this configuration.');
				}
				this.controller.abort();
				const controller = this.controller = new AbortController();
				// The old program must be gone before its executable is built over.
				this.running = this.running.then(() => controller.signal.aborted
					? reply({ error: { showUser: false } }, 'Run cancelled.')
					: this.launch(reply, config, true));
				break;
			}
			case 'disconnect':
			case 'terminate':
				this.closed = true;
				this.controller.abort();
				return Promise.resolve(this.running).then(() => reply());
			case 'setBreakpoints':
			case 'setExceptionBreakpoints':
				return reply({ breakpoints: [] });
			case 'threads':
				return reply({ threads: [] });
			default:
				reply({}, 'This action requires a debugger.');
		}
	}

	async launch(reply, config, restarting = false) {
		const controller = this.controller;
		const { signal } = controller;
		let started = false;
		const onStart = () => {
			if (!started) reply();
			started = true;
		};
		let exitCode;
		try {
			exitCode = await this.runner.run(config, controller, onStart);
			if (!started) throw new Error('The program did not start. See the terminal for details.');
		} catch (error) {
			// A replaced or stopped launch is quiet; a build that a newer one terminated ends its session.
			if (!signal.aborted && error.name !== 'AbortError') this.runner.report(error);
			if (!started) reply({ error: { showUser: false } }, error.message);
		}
		// A replaced or closed launch leaves the session to its successor.
		if (this.closed || this.controller !== controller) return;
		if (exitCode !== undefined) this.send({ type: 'event', event: 'exited', body: { exitCode } });
		if (started || restarting) this.send({ type: 'event', event: 'terminated' });
	}

	dispose() {
		this.closed = true;
		this.controller.abort();
		this.messages.dispose();
	}
}

module.exports = { RunAdapter };
