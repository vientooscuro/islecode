'use strict';
// The editor's end of the link to the kit: a unix socket in a folder only this user can open (mode 0700, a name
// nobody can guess), one connection, and a random token the app presents first. No TCP port is ever opened.
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { encode, Decoder, parseJson, parseFrame, validateKitMessage, KIND_JSON, KIND_FRAME } = require('./protocol');

const HELLO_TIMEOUT_MS = 30_000;

class Channel extends EventEmitter {
	constructor() {
		super();
		this.token = crypto.randomBytes(24).toString('hex');
		this.dir = undefined;
		this.socketPath = undefined;
		this.server = undefined;
		this.connection = undefined;
		this.closed = false;
	}

	/** Creates the folder and starts listening; resolves with { socketPath, token }. */
	async listen() {
		// TMPDIR keeps the path under the 104 bytes a unix socket address allows.
		this.dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rsp-'));
		await fs.promises.chmod(this.dir, 0o700);
		this.socketPath = path.join(this.dir, 's');
		this.server = net.createServer(socket => this.accept(socket));
		await new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(this.socketPath, resolve);
		});
		await fs.promises.chmod(this.socketPath, 0o600);
		return { socketPath: this.socketPath, token: this.token };
	}

	accept(socket) {
		if (this.connection) {
			socket.destroy();
			return;
		}
		const decoder = new Decoder();
		let authenticated = false;
		const timer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
		socket.on('data', chunk => {
			let messages;
			try {
				messages = decoder.push(chunk);
			} catch {
				socket.destroy();
				return;
			}
			for (const { kind, payload } of messages) {
				if (!authenticated) {
					const hello = kind === KIND_JSON ? validateKitMessage(parseJson(payload)) : undefined;
					const given = Buffer.from(hello?.token ?? '');
					const expected = Buffer.from(this.token);
					if (hello?.type !== 'hello' || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
						socket.destroy();
						return;
					}
					authenticated = true;
					clearTimeout(timer);
					this.connection = socket;
					this.emit('connected', { pid: hello.pid });
				} else if (kind === KIND_JSON) {
					const message = validateKitMessage(parseJson(payload));
					if (message && message.type !== 'hello') {
						this.emit('message', message);
					}
				} else if (kind === KIND_FRAME) {
					const frame = parseFrame(payload);
					if (frame) {
						this.emit('frame', frame);
					}
				}
			}
		});
		socket.on('error', () => socket.destroy());
		socket.on('close', () => {
			clearTimeout(timer);
			if (this.connection === socket) {
				this.connection = undefined;
				this.emit('disconnected');
			}
		});
	}

	get connected() {
		return Boolean(this.connection);
	}

	send(message) {
		this.connection?.write(encode(KIND_JSON, message));
	}

	async close() {
		if (this.closed) {
			return;
		}
		this.closed = true;
		this.connection?.destroy();
		await new Promise(resolve => (this.server ? this.server.close(resolve) : resolve()));
		if (this.dir) {
			await fs.promises.rm(this.dir, { recursive: true, force: true });
		}
	}
}

module.exports = { Channel };
