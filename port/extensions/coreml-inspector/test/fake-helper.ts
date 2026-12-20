// A stand-in for the Swift helper speaking the same JSON lines (helper/main.swift): `ping`, `echo`, `slow` (progress
// every 20 ms until cancelled), `stuck` (ignores cancel), `crash` (exits with a message on stderr).
import { createInterface } from 'node:readline';

const cancelled = new Set<number>();
const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', line => {
	const request = JSON.parse(line);
	if (request.method === 'cancel') {
		cancelled.add(request.params.id);
		return;
	}
	const { id, method, params } = request;
	switch (method) {
		case 'ping':
			send({ id, result: { version: 1, pid: process.pid } });
			break;
		case 'echo':
			send({ id, result: params });
			break;
		case 'fail':
			send({ id, error: { code: 'load-failed', message: 'Unable to load model.' } });
			break;
		case 'slow': {
			let done = 0;
			const timer = setInterval(() => {
				if (cancelled.has(id)) {
					clearInterval(timer);
					send({ id, error: { code: 'cancelled', message: 'Cancelled.' } });
					return;
				}
				send({ id, progress: { done: ++done, total: params.total } });
				if (done === params.total) {
					clearInterval(timer);
					send({ id, result: { done } });
				}
			}, 20);
			break;
		}
		case 'stuck':
			break;
		case 'crash':
			process.stderr.write('fatal: something broke\n');
			process.exit(3);
	}
}).on('close', () => process.exit(0));
