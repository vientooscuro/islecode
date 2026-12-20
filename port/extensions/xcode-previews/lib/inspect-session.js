'use strict';
// The app runs as it is and the kit answers only a request for its view hierarchy.
const { PreviewSession } = require('./session');

class InspectSession extends PreviewSession {
	constructor(options) {
		super(options);
		this.mode = 'inspect';
	}

	/** Asks the kit to write the hierarchy into `dir`; resolves with the file. */
	async dump(dir) {
		if (!this.channel?.connected) {
			throw new Error('The inspector is not connected.');
		}
		const reply = this.waitFor(this.channel, 'hierarchy', 30_000);
		this.channel.send({ type: 'hierarchy', dir });
		const message = await reply;
		if (message.error || message.file !== `${dir}/hierarchy.json`) {
			throw new Error(message.error || 'The inspector did not return the requested file.');
		}
		return message.file;
	}
}

module.exports = { InspectSession };
