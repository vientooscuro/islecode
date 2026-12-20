// Speaks the helper's protocol for lib/helper-client.js tests: a run waits `delay` ms unless cancelled first.
const readline = require('node:readline');
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
if (process.env.FAKE_HELPER_FAIL) {
	process.stderr.write('no Metal device\n');
	send({ ready: false, error: 'This Mac has no Metal device.' });
	process.exit(1);
}
send({ ready: true, device: 'Fake GPU' });
const cancelled = new Set();
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => {
	const request = JSON.parse(line);
	if (request.op === 'cancel') {
		cancelled.add(request.target);
		return;
	}
	if (request.op === 'crash') {
		process.stderr.write('fatal: out of memory\n');
		process.exit(3);
	}
	setTimeout(() => {
		if (cancelled.has(request.id)) return send({ id: request.id, ok: false, stage: 'cancelled', error: 'Cancelled.' });
		send({ id: request.id, ok: true, echo: request, cancelledSoFar: [...cancelled] });
	}, request.delay ?? 0);
});
