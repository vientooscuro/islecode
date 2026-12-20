'use strict';
// A PreviewSession that starts the app in inspect mode: the app runs as it is and the kit only answers a request for
// its view hierarchy. It reuses the build, install and launch of the preview session.
const { PreviewSession } = require('./session');

class InspectSession extends PreviewSession {
	constructor(options) {
		super(options);
		this.mode = 'inspect';
	}

	waitFor(channel, event) {
		// An inspected app sends no catalog: it is ready when the kit connected.
		return event === 'catalog' ? new Promise((resolve, reject) => {
			if (channel.connected) {
				resolve();
				return;
			}
			const timer = setTimeout(() => reject(new Error('The app did not connect the inspector in time.')), 60_000);
			channel.once('connected', () => {
				clearTimeout(timer);
				resolve();
			});
		}) : super.waitFor(channel, event);
	}

	/** Asks the kit to write the hierarchy into `dir`; resolves with the file. */
	dump(dir) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => done(new Error('The app did not answer in time.')), 30_000);
			const done = (error, file) => {
				clearTimeout(timer);
				this.off('hierarchy', onHierarchy);
				error ? reject(error) : resolve(file);
			};
			const onHierarchy = message => {
				if (message.error || message.file !== `${dir}/hierarchy.json`) {
					done(new Error(message.error || 'The inspector did not return the requested file.'));
				} else {
					done(undefined, message.file);
				}
			};
			this.on('hierarchy', onHierarchy);
			this.channel.send({ type: 'hierarchy', dir });
		});
	}

	async stop({ terminate = true } = {}) {
		if (!terminate) {
			this.app = undefined;
			this.bootedByUs = false;
		}
		await super.stop();
	}
}

module.exports = { InspectSession };
