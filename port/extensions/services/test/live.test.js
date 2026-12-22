'use strict';
// A real server in a temporary folder: found, named, grouped and stopped with the system's own tools.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { homedir, tmpdir } = require('node:os');
const { join } = require('node:path');
const { createSystem } = require('../lib/system');
const { Scanner } = require('../lib/scanner');
const { signal, exited } = require('../lib/stop');
const { probe, taken } = require('../lib/http');

const supported = process.platform === 'darwin' || (process.platform === 'linux' && ['/usr/bin/ss', '/bin/ss', '/usr/sbin/ss'].some(existsSync));

test('finds, probes and stops a real server', { skip: !supported, timeout: 30_000 }, async t => {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), 'services-test-')));
	writeFileSync(join(folder, 'server.js'), "const s=require('http').createServer((q,r)=>r.end('ok'));s.listen(0,'127.0.0.1',()=>console.log(s.address().port));");
	const child = spawn(process.execPath, ['server.js', '--token', 'not-a-real-value'], { cwd: folder, env: { ...process.env, SERVICES_TEST: '1' }, stdio: ['ignore', 'pipe', 'inherit'] });
	t.after(() => {
		child.kill('SIGKILL');
		rmSync(folder, { recursive: true, force: true });
	});
	const port = await new Promise(resolve => child.stdout.once('data', data => resolve(Number(data))));
	const system = createSystem();
	const scanner = new Scanner({ system, folders: () => [folder], terminals: async () => new Set(), trusted: () => false, onRows: () => {}, home: homedir(), exec: async () => '' });
	const row = (await scanner.scan()).rows.find(row => row.pid === child.pid);
	assert.ok(row, 'the server is listed');
	assert.deepEqual([row.ports, row.group, row.canStop, row.cwd], [[port], 'project', true, folder]);
	assert.match(row.name, /server\.js$/);
	assert.ok(row.command.endsWith('server.js --token ***'), row.command);
	const current = await system.one(child.pid);
	assert.ok((await system.envNames(child.pid, current.command)).includes('SERVICES_TEST'));
	assert.equal(await probe(port, '127.0.0.1'), `http://localhost:${port}`);
	assert.equal(await signal(system, row, 'SIGTERM'), 'sent');
	assert.equal(await exited(system, row), true);
	assert.equal(await taken(port), false);
});
