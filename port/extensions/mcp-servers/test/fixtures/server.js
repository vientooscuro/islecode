'use strict';
// A fake stdio MCP server; the first argument picks how it misbehaves.
const mode = process.argv[2] ?? 'ok';
if (mode === 'crash') {
	process.stderr.write(`cannot start: bad key ${process.env.API_KEY}\n`);
	process.exit(2);
}
if (mode === 'garbage') {
	setInterval(() => process.stdout.write('not json at all\n'), 1);
}
if (mode === 'child') {
	// A grandchild that outlives its parent unless the whole group is stopped.
	const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
	require('fs').writeFileSync(process.argv[3], String(child.pid));
}
const tools = [
	{ name: 'search', description: 'Searches things.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
	{ name: 'echo', description: `The key is ${process.env.API_KEY ?? 'unset'}`, inputSchema: { type: 'object' } },
];
let buffer = '';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
process.stdin.on('data', chunk => {
	buffer += chunk;
	for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		if (mode === 'hang' || mode === 'garbage' || message.id === undefined || !message.method) {
			continue;
		}
		if (message.method === 'initialize') {
			process.stdout.write('a log line on stdout\n');
			send({ id: 'server-1', method: 'ping' });
			send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
		} else if (mode === 'error') {
			send({ id: message.id, error: { code: -32000, message: 'Unauthorized: token expired' } });
		} else if (message.params.cursor) {
			send({ id: message.id, result: { tools: [tools[1]] } });
		} else {
			send({ id: message.id, result: { tools: [tools[0]], nextCursor: 'more' } });
		}
	}
});
process.stdin.on('end', () => process.exit(0));
