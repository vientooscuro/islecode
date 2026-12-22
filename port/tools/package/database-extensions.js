#!/usr/bin/env node
// Package both built-ins, including a self-contained Ozma VSIX for editors without Databases.
// Run with @vscode/vsce on PATH. Dependency installation is shared with build-exthost.
const { execFileSync } = require('node:child_process');
const { cpSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');

const root = resolve(__dirname, '../../..');
const temp = mkdtempSync(join(tmpdir(), 'isle-databases-'));
const output = resolve(process.argv[2] || '.');
const common = ['extension.js', 'worker.js', 'drivers.js', 'agent.js', 'agent-host.js', 'session.js', 'combine.js', 'load.js', 'files.js', 'readonly.js', 'shared.js', 'grid.js', 'results.js', 'panel.js', 'panel.html', 'panel.css', 'project.js', 'vault.js', 'tree.js', 'tabs.js', 'tab.js', 'tab.html'];
try {
	for (const name of ['databases', 'ozma']) {
		const src = join(root, 'port/extensions', name);
		const cwd = join(temp, name);
		const manifest = require(join(src, 'package.json'));
		cpSync(src, cwd, { recursive: true, filter: file => file !== join(src, 'test') });
		if (name === 'ozma') {
			delete manifest.extensionDependencies;
			for (const file of common) cpSync(join(src, '../databases', file), join(cwd, 'standalone', file));
			cpSync(join(src, '../agent-workspace/lib/notify.js'), join(cwd, 'standalone/notify.js'));
		}
		if (name === 'databases') {
			cpSync(join(src, '../ozma/tokens.js'), join(cwd, 'tokens.js'));
			cpSync(join(src, '../agent-workspace/lib/notify.js'), join(cwd, 'notify.js'));
		}
		for (const file of ['LICENSE.txt', 'NOTICE.txt']) cpSync(join(root, file), join(cwd, file));
		writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest, null, 2));
		execFileSync('vsce', ['package', '--allow-missing-repository', '--out',
			join(output, name + '-' + manifest.version + '.vsix')], { cwd, stdio: 'inherit' });
	}
} finally {
	rmSync(temp, { recursive: true, force: true });
}
