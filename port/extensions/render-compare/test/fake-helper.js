// A stand-in for the Swift helper that speaks its protocol (helper/main.swift): JSON lines, progress, cancel.
const jobs = new Map();
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
send({ ready: true, protocol: 1 });

let buffer = '';
process.stdin.on('data', chunk => {
	buffer += chunk;
	let index;
	while ((index = buffer.indexOf('\n')) >= 0) {
		const line = buffer.slice(0, index);
		buffer = buffer.slice(index + 1);
		handle(JSON.parse(line));
	}
});
process.stdin.on('end', () => process.exit(0));

function handle(request) {
	const { id, op } = request;
	if (op === 'cancel') {
		const job = jobs.get(request.target);
		if (job) {
			clearInterval(job);
			jobs.delete(request.target);
			send({ id: request.target, error: 'Cancelled', cancelled: true });
		}
		return;
	}
	if (op === 'echo') send({ id, result: { echo: request.value } });
	else if (op === 'fail') send({ id, error: 'b.png is not a picture ImageIO can decode.' });
	else if (op === 'big') {
		// One line of 2 MB written in pieces, as a large PNG answer arrives.
		const text = JSON.stringify({ id, result: { png: 'x'.repeat(2 * 1024 * 1024) } }) + '\n';
		for (let i = 0; i < text.length; i += 65536) process.stdout.write(text.slice(i, i + 65536));
	} else if (op === 'slow') {
		let frame = 0;
		jobs.set(id, setInterval(() => {
			send({ id, progress: { frame: frame++ } });
			if (frame === request.frames) {
				clearInterval(jobs.get(id));
				jobs.delete(id);
				send({ id, result: { frames: frame } });
			}
		}, 5));
	} else if (op === 'exit') {
		process.stderr.write('helper: fatal error\n');
		process.exit(3);
	}
}
