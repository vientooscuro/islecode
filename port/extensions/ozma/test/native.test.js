'use strict';

const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const { open } = require('../native');

test('native UserString language follows the originating UserView and disposal cancels late replies', async () => {
	const worker = new EventEmitter();
	const messages = [];
	worker.postMessage = data => messages.push(data);
	const calls = [];
	let resume;
	const vscode = {
		env: { language: 'pt-BR' },
		workspace: { isTrusted: true },
		commands: { async executeCommand(command, data) {
			assert.equal(command, '_isle.ozma.userView');
			calls.push(data);
			if (data.open) return { type: 'load', limit: 50, offset: 0 };
			if (data.disconnect) return false;
			if (!data.closed) return new Promise(resolve => { resume = resolve; });
		} },
	};
	const item = { schema: 'crm', name: 'deals' };
	const actions = [{ schema: 'crm', name: 'submit' }];
	const view = await open({ vscode, worker, item, args: '{"id":5}', actions, connection: 'Test' });
	assert.deepEqual(calls[0].actions, actions);
	assert.equal(calls[0].schema, item.schema);
	assert.deepEqual(calls[0].args, { id: 5 });
	assert.deepEqual(messages[0].args, { id: 5 });
	assert.equal(messages[0].language, 'pt-BR');
	assert.equal(messages[0].operation.type, 'load');
	worker.emit('message', { session: 'other', saved: true });
	assert.equal(calls.length, 1);
	worker.emit('message', { session: messages[0].session, view: {} });
	assert.equal(await view.disconnect(), false);
	assert.equal(worker.listenerCount('message'), 1);
	view.dispose();
	resume({ type: 'action' });
	await view.closed;
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(worker.listenerCount('message'), 0);
	assert.equal(messages.length, 1);
	assert.equal(calls.at(-1).closed, true);
});
