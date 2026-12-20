'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { configure, entryPoint } = require('./jvm');

test('JVM main class follows the file facade, package and static owner', () => {
	assert.equal(entryPoint('Bridge.java', 'package demo;\nclass Bridge { public static void main(String[] args) {} }'), 'demo.Bridge');
	assert.equal(entryPoint('app.kt', 'package demo\nsuspend fun main() {}'), 'demo.AppKt');
	assert.equal(entryPoint('app.kt', '@file:JvmName("Launcher")\nfun main() {}'), 'Launcher');
	assert.equal(entryPoint('app.kt', 'object Runner {\n @JvmStatic fun main(args: Array<String>) {} }'), 'Runner');
	assert.equal(entryPoint('helper.kt', 'fun maintain() {}'), undefined);
});

test('mixed projects use the closest module and the workspace wrapper only for launch', async t => {
	const root = await mkdtemp(join(tmpdir(), 'mixed project '));
	t.after(() => rm(root, { recursive: true, force: true }));
	const module = join(root, 'app');
	await mkdir(join(module, 'src/main/kotlin'), { recursive: true });
	await writeFile(join(module, 'build.gradle.kts'), '');
	await writeFile(join(root, 'gradlew'), '');
	const calls = [];
	const input = { root, file: join(module, 'Bridge.java'), run: (...args) => calls.push(args),
		vscode: { extensions: { getExtension: id => id === 'fwcd.kotlin' } } };
	const config = { request: 'launch', mainClass: 'demo.Bridge' };
	const result = await configure({ ...input, config });
	assert.deepEqual(result, { ...config, type: 'kotlin', projectRoot: module });
	const attach = await configure({ ...input, config: { request: 'attach', port: 5005 } });
	assert.equal(attach.hostName, 'localhost');
	assert.equal(attach.timeout, 30000);
	await configure({ ...input, config: { ...config, preLaunchTask: 'compile' } });
	assert.deepEqual(calls, [[process.platform === 'win32' ? 'gradle' : join(root, 'gradlew'), ['--console=plain', 'classes'], module]]);
	await assert.rejects(configure({ ...input, config: { ...config, projectRoot: '..' } }), /inside/);
	await assert.rejects(configure({ ...input, config: { ...config, engine: 'java' } }), /redhat.java/);
});
