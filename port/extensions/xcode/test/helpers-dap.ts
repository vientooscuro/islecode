import { spawn } from 'node:child_process';

// A minimal Debug Adapter Protocol client over stdio: enough to launch a program and ask whether a breakpoint resolves.
export function dapClient(adapter: string) {
	const child = spawn(adapter, [], { stdio: ['pipe', 'pipe', 'ignore'] });
	let buffer = Buffer.alloc(0);
	let seq = 1;
	const waiting = new Map<number, (message: any) => void>();
	const events: any[] = [];
	const listeners: ((event: any) => void)[] = [];
	child.stdout.on('data', chunk => {
		buffer = Buffer.concat([buffer, chunk]);
		for (;;) {
			const end = buffer.indexOf('\r\n\r\n');
			const length = end < 0 ? 0 : Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())?.[1]);
			if (end < 0 || buffer.length < end + 4 + length) {
				return;
			}
			const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
			buffer = buffer.subarray(end + 4 + length);
			if (message.type === 'response') {
				waiting.get(message.request_seq)?.(message);
			} else {
				events.push(message);
				listeners.forEach(listener => listener(message));
			}
		}
	});
	const send = (command: string, args: object = {}) =>
		new Promise<any>(resolve => {
			const id = seq++;
			waiting.set(id, resolve);
			const body = JSON.stringify({ seq: id, type: 'request', command, arguments: args });
			child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
		});
	const event = (name: string, timeoutMs = 20000) =>
		new Promise<any>((resolve, reject) => {
			const found = events.find(item => item.event === name);
			if (found) return resolve(found);
			const timer = setTimeout(() => reject(new Error(`no ${name} event`)), timeoutMs);
			listeners.push(item => item.event === name && (clearTimeout(timer), resolve(item)));
		});
	return { send, event, close: () => child.kill('SIGKILL') };
}
