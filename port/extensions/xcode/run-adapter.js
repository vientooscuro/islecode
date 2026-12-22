'use strict';
const vscode = require('vscode');
const { DEBUG_TYPE } = require('./lib/debug');
const { runConfiguration } = require('./run');
const { ending, track } = require('./lib/runs');

// A noDebug launch still has a session for Stop, Restart and postDebugTask. Only Run owns the process.
class RunAdapter {
	constructor(env, session) {
		this.env = env;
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
				if (!this.running || this.controller.signal.aborted || config.type !== DEBUG_TYPE || config.noDebug !== true || config.request !== 'launch') {
					return reply({}, 'Run cannot restart this configuration.');
				}
				// A new launch may need the same simulator. Wait for the previous console to release it.
				this.controller.abort();
				this.controller = new AbortController();
				const { signal } = this.controller;
				this.running = this.running.then(() => signal.aborted
					? reply({ error: { showUser: false } }, 'Run cancelled.')
					: this.launch(reply, config, true));
				break;
			}
			case 'disconnect':
			case 'terminate':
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
		const session = this.controller.signal;
		// Xcode: Stop ends the run but keeps the session here to report it over.
		const stopper = new AbortController();
		const signal = AbortSignal.any([session, stopper.signal]);
		const launches = this.env.launches ??= new Set();
		launches.add(stopper);
		let started = false;
		let ended;
		const onLaunch = () => {
			started = true;
			reply();
		};
		try {
			const previous = ending(this.env, signal);
			if (previous) await previous;
			ended = track(this.env, signal);
			await runConfiguration(this.env, this.session.workspaceFolder, config, { signal, onLaunch });
			if (!started) reply({ error: { showUser: false } }, 'Run cancelled.');
		} catch (error) {
			if (!started) reply({ error: { showUser: !signal.aborted && error.name !== 'AbortError' } }, error.message);
			else if (!signal.aborted) {
				this.send({ type: 'event', event: 'output', body: { category: 'stderr', output: error.message + '\n' } });
				void vscode.window.showErrorMessage('Xcode: ' + error.message);
			}
		} finally {
			ended?.();
			launches.delete(stopper);
		}
		if ((started || restarting || stopper.signal.aborted) && !session.aborted) this.send({ type: 'event', event: 'terminated' });
	}

	dispose() {
		this.controller.abort();
		this.messages.dispose();
	}
}

module.exports = { RunAdapter };
