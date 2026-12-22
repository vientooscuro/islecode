'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const formats = require('../lib/formats');
const jsonc = require('../lib/jsonc');
const toml = require('../lib/toml');
const { merge, agentTotals, formatTokens } = require('../lib/model');
const { writeFile } = require('../lib/write');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-formats-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

const put = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

const home = path.join(scratch, 'home');
const root = path.join(scratch, 'project');
put(path.join(root, '.mcp.json'), '{\n  // shared\n  "mcpServers": {\n    "docs": { "type": "http", "url": "https://docs.example/mcp" },\n    "db": { "command": "npx", "args": ["-y", "db-server"] },\n  }\n}\n');
put(path.join(root, '.cursor/mcp.json'), '{"mcpServers":{"db":{"command":"npx","args":["-y","db-server","--write"]}}}');
put(path.join(root, '.vscode/mcp.json'), '{\n\t"servers": {\n\t\t"documentation": { "type": "http", "url": "https://docs.example/mcp/" },\n\t},\n}\n');
put(path.join(root, '.codex/config.toml'), '[mcp_servers.db]\ncommand = "npx"\nargs = ["-y", "db-server"]\n');
put(path.join(root, '.claude/settings.local.json'), '{ "disabledMcpjsonServers": ["docs"] }');
put(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { notes: { command: 'notes' } }, projects: { [root]: { mcpServers: { local: { command: 'local-server' } } } } }, null, 2));
put(path.join(home, '.codex/config.toml'), 'model = "x"\n\n[mcp_servers.notes]\ncommand = "notes"\nenabled = false\n');
put(path.join(home, '.cursor/mcp.json'), '{ broken');

test('every format is read, merged by name and endpoint, and a difference is seen', async () => {
	const loaded = await formats.load({ root, home });
	assert.deepStrictEqual(loaded.problems.map(problem => problem.source.id), ['cursor.user']);
	const servers = merge(loaded.entries);
	assert.deepStrictEqual(servers.map(s => [s.name, s.agents, s.different]), [
		['db', ['claude', 'codex', 'cursor'], true],
		['docs', ['claude', 'vscode'], false],
		['local', ['claude'], false],
		['notes', ['claude', 'codex'], false],
	]);
	assert.deepStrictEqual(servers[1].names, ['docs', 'documentation']);
	assert.strictEqual(servers[1].entries[0].disabled, true);
	assert.strictEqual(servers[1].entries[0].canToggle, true);
	assert.strictEqual(servers[3].entries[1].disabled, true);
	const totals = agentTotals(servers, entry => (entry.name === 'db' ? { status: 'ok', tools: [{ name: 'q', tokens: 1200 }] } : undefined));
	assert.deepStrictEqual(totals.map(t => [t.agent, t.tokens, t.unknown]), [['claude', 1200, 2], ['codex', 1200, 0], ['cursor', 1200, 0], ['vscode', 0, 1]]);
	assert.strictEqual(formatTokens(1200), '~1.2k');
	assert.strictEqual(formatTokens(12000), '~12k');
});

const TOML = `# my config
model = "gpt"  # keep
notify = [
  "a", # in an array
]

[mcp_servers.one]   # first
command = "one"
args = [
  "-y",
  "pkg",
]

[mcp_servers.one.env]
A = '1'

# about two
[mcp_servers."two"]
url = "https://two.example/mcp"
http_headers = { "X-Key" = "v" }

[profiles.fast]
banner = """
[mcp_servers.fake]
"""
`;

test('toml: parsing', () => {
	const data = toml.toObject(toml.parse(TOML));
	assert.deepStrictEqual(Object.keys(data.mcp_servers), ['one', 'two']);
	assert.deepStrictEqual(data.mcp_servers.one, { command: 'one', args: ['-y', 'pkg'], env: { A: '1' } });
	assert.strictEqual(data.profiles.fast.banner, '[mcp_servers.fake]\n');
	assert.throws(() => toml.parse('[a\nsecret = 1'), /line 1/);
	assert.throws(() => toml.toObject(toml.parse('a = 1\na = 2')), /twice/);
});

test('toml: edits keep every other byte', () => {
	const off = toml.setEnabled(TOML, 'one', false);
	assert.strictEqual(off, TOML.replace('# first\n', '# first\nenabled = false\n'));
	assert.strictEqual(toml.setEnabled(off, 'one', true), TOML);
	assert.strictEqual(toml.removeServer(TOML, 'one'), TOML.replace(/\[mcp_servers\.one\][\s\S]*A = '1'\n\n/, ''));
	const added = toml.setServer(TOML, 'three', { command: 'three', args: ['a'], env: { B: 'x"y' } });
	assert.strictEqual(added, TOML + '\n[mcp_servers.three]\ncommand = "three"\nargs = ["a"]\nenv = { B = "x\\"y" }\n');
	const replaced = toml.setServer(TOML, 'two', { url: 'https://new.example' });
	assert.strictEqual(replaced, TOML.replace(/url = "https:\/\/two[^\n]*\nhttp_headers[^\n]*\n/, 'url = "https://new.example"\n'));
	const source = { kind: 'toml', keyPath: ['mcp_servers'] };
	assert.throws(() => formats.edit(source, 'mcp_servers = { one = { command = "x" } }\n', 'one', { remove: true }), /inline/);
	assert.throws(() => formats.edit(source, '[mcp_servers]\none.command = "x"\n', 'one', { enabled: false }), /by hand/);
	assert.strictEqual(formats.edit(source, '[mcp_servers]\none.command = "x"\ntwo.command = "y"\n', 'one', { remove: true }), '[mcp_servers]\ntwo.command = "y"\n');
});

test('jsonc: edits keep comments, commas and layout', () => {
	const text = '{\r\n\t// head\r\n\t"mcpServers": {\r\n\t\t"a": { "command": "a" }, // first\r\n\t\t/* b */\r\n\t\t"b": {\r\n\t\t\t"command": "b"\r\n\t\t}\r\n\t},\r\n\t"other": [1, 2,],\r\n}\r\n';
	const removedA = jsonc.set(text, ['mcpServers', 'a'], undefined);
	assert.strictEqual(removedA, text.replace('\t\t"a": { "command": "a" }, // first\r\n', ''));
	const removedB = jsonc.set(text, ['mcpServers', 'b'], undefined);
	assert.strictEqual(removedB, text.replace(', // first', ' // first').replace('\t\t"b": {\r\n\t\t\t"command": "b"\r\n\t\t}\r\n', ''));
	const added = jsonc.set(text, ['mcpServers', 'c'], { command: 'c' });
	assert.strictEqual(added, text.replace('\t\t}\r\n\t},', '\t\t},\r\n\t\t"c": {\r\n\t\t\t"command": "c"\r\n\t\t}\r\n\t},'));
	assert.strictEqual(jsonc.set('', ['mcpServers', 'x'], { command: 'x' }), '{\n  "mcpServers": {\n    "x": {\n      "command": "x"\n    }\n  }\n}\n');
	assert.strictEqual(jsonc.set('{"a":1}', ['b'], 2), '{"a":1, "b": 2}');
	assert.strictEqual(jsonc.set('{"a":1, "b":2}', ['b'], undefined), '{"a":1}');
	assert.strictEqual(jsonc.set('{"a":1, "b":2}', ['a'], undefined), '{"b":2}');
	const list = jsonc.toggleItem('{\n  // why\n  "permissions": {}\n}\n', ['disabledMcpjsonServers'], 'a', true);
	assert.strictEqual(list, '{\n  // why\n  "permissions": {},\n  "disabledMcpjsonServers": [\n    "a"\n  ]\n}\n');
	assert.strictEqual(jsonc.toggleItem('{"disabledMcpjsonServers":["a","b"]}', ['disabledMcpjsonServers'], 'a', false), '{"disabledMcpjsonServers":["b"]}');
	assert.throws(() => jsonc.parse('{"k": "secret" "x"}'), error => !error.message.includes('secret'));
});

test('converting between formats', () => {
	const config = formats.readConfig('claude', { command: 'srv', env: { TOKEN: '${TOKEN}', MODE: 'ro' } });
	assert.deepStrictEqual(formats.toTarget(config, { agent: 'codex', scope: 'user' }), { command: 'srv', env_vars: ['TOKEN'], env: { MODE: 'ro' } });
	assert.deepStrictEqual(formats.toTarget(config, { agent: 'vscode', scope: 'project' }), { type: 'stdio', command: 'srv', env: { TOKEN: '${env:TOKEN}', MODE: 'ro' } });
	const codex = formats.readConfig('codex', { url: 'https://x.example', bearer_token_env_var: 'T', env_http_headers: { 'X-A': 'A' } });
	assert.deepStrictEqual(formats.toTarget(codex, { agent: 'claude', scope: 'user' }), { type: 'http', url: 'https://x.example', headers: { 'X-A': '${A}', Authorization: 'Bearer ${T}' } });
	const folder = formats.readConfig('cursor', { command: '${workspaceFolder}/bin/srv' });
	assert.strictEqual(formats.toTarget(folder, { agent: 'claude', scope: 'project' }).command, './bin/srv');
	assert.throws(() => formats.toTarget(folder, { agent: 'claude', scope: 'user' }), /workspaceFolder/);
	assert.throws(() => formats.toTarget(formats.readConfig('claude', { command: 'a', args: ['${X}'] }), { agent: 'codex' }), /does not expand/);
	assert.throws(() => formats.toTarget(formats.readConfig('claude', { type: 'sse', url: 'https://x' }), { agent: 'codex' }), /SSE/);
});

test('writing is atomic, keeps the mode and stays in the project', async () => {
	const file = path.join(scratch, 'write', 'a.json');
	await writeFile(file, 'one');
	assert.strictEqual(fs.statSync(file).mode & 0o777, process.platform === 'win32' ? fs.statSync(file).mode & 0o777 : 0o600);
	await assert.rejects(writeFile(file, 'two', { expected: 'stale' }), /changed/);
	await writeFile(file, 'two', { expected: 'one' });
	assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['a.json']);
	const inner = path.join(scratch, 'repo');
	fs.mkdirSync(inner);
	fs.symlinkSync(file, path.join(inner, '.mcp.json'));
	await assert.rejects(writeFile(path.join(inner, '.mcp.json'), 'x', { expected: 'two', root: inner }), /out of the project/);
	fs.symlinkSync(path.join(scratch, 'write'), path.join(inner, '.cursor'));
	await assert.rejects(writeFile(path.join(inner, '.cursor', 'new.json'), 'x', { root: inner }), /out of the project/);
});

test('a project file that links out of the project is named and not read', { skip: process.platform === 'win32' }, async () => {
	const project = path.join(scratch, 'linked');
	const secret = path.join(scratch, 'secret.json');
	put(secret, '{"mcpServers":{"private":{"command":"private-command"}}}');
	fs.mkdirSync(path.join(project, '.cursor'), { recursive: true });
	fs.symlinkSync(secret, path.join(project, '.mcp.json'));
	put(path.join(project, 'shared.json'), '{"mcpServers":{"own":{"command":"own"}}}');
	fs.symlinkSync('../shared.json', path.join(project, '.cursor/mcp.json'));
	const { entries, problems } = await formats.load({ root: project, home: path.join(scratch, 'nobody') });
	assert.deepStrictEqual(entries.map(entry => entry.name), ['own']);
	assert.deepStrictEqual(problems.map(problem => problem.message), ['is a link that leads out of the project']);
});
