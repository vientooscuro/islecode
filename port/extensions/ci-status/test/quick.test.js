'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { reproduceCommand } = require('../lib/summary');
const { parseRemoteUrl } = require('../lib/remotes');

test('a hostile workflow and a hostile remote are read in linear time', async () => {
	await quick([long('\n'), long('\r\n'), long('\n ')], text => reproduceCommand(`jobs:\n  a:\n    steps:\n      - run: ${text}`, 'x'));
	await quick([`git@github.com:${long('/')}x`, `https://github.com/${long('/')}x`], text => parseRemoteUrl(text, ['github.com']));
});
