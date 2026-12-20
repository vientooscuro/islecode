import { beforeAll, expect, test } from 'bun:test';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
const { Channel } = require('../lib/channel');
const { encode } = require('../lib/protocol');

beforeAll(async () => {
	const child = require('node:child_process').spawn('/usr/bin/true');
	await Promise.race([new Promise(resolve => child.on('close', resolve)), Bun.sleep(500)]);
});

const connect = (path: string) => new Promise<net.Socket>(resolve => { const s = net.connect(path, () => resolve(s)); });
const closed = (socket: net.Socket) => new Promise(resolve => socket.on('close', resolve));

test('the folder and socket are private, the token is checked, one connection only', async () => {
	const channel = new Channel();
	const { socketPath, token } = await channel.listen();
	expect(fs.statSync(socketPath.replace(/\/s$/, '')).mode & 0o777).toBe(0o700);
	expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
	const bad = await connect(socketPath);
	bad.write(encode(1, { type: 'hello', token: 'x'.repeat(token.length) }));
	await closed(bad);
	expect(channel.connected).toBe(false);
	const good = await connect(socketPath);
	const hello = new Promise(resolve => channel.once('connected', resolve));
	good.write(encode(1, { type: 'hello', token, pid: 42 }));
	expect(await hello).toEqual({ pid: 42 });
	const second = await connect(socketPath);
	await closed(second);
	const messages: any[] = [];
	channel.on('message', (m: any) => messages.push(m));
	good.write(encode(1, { type: 'error', message: 'boom', extra: 'dropped' }));
	good.write(encode(1, { type: 'bogus' }));
	await Bun.sleep(50);
	expect(messages).toEqual([{ type: 'error', message: 'boom' }]);
	await channel.close();
	expect(fs.existsSync(socketPath)).toBe(false);
});

test('garbage before the hello closes the connection', async () => {
	const channel = new Channel();
	const { socketPath } = await channel.listen();
	const socket = await connect(socketPath);
	socket.write(Buffer.alloc(16, 0xff));
	await closed(socket);
	await channel.close();
});

function client(channel: any) {
	const socket = Object.assign(new EventEmitter(), {
		destroyed: false,
		destroy() {
			this.destroyed = true;
			this.emit('close');
		},
		hello(pid: number) {
			this.emit('data', encode(1, { type: 'hello', token: channel.token, pid }));
		},
	});
	channel.accept(socket);
	return socket;
}

test('only the first completed handshake owns the channel, even after a disconnect', async () => {
	const channel = new Channel();
	const connected: number[] = [];
	channel.on('connected', ({ pid }: { pid: number }) => connected.push(pid));
	const first = client(channel);
	const second = client(channel);
	second.hello(42);
	first.hello(24);
	expect(connected).toEqual([42]);
	expect(first.destroyed).toBe(true);
	second.destroy();
	expect(client(channel).destroyed).toBe(true);
	await channel.close();
});

test('closing the panel closes clients that have not sent hello yet', async () => {
	const channel = new Channel();
	const pending = client(channel);
	try {
		await channel.close();
		expect(pending.destroyed).toBe(true);
	} finally {
		pending.destroy();
	}
});
