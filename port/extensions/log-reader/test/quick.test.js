'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { maskEvent } = require('../lib/mask');

test('a hostile log line is masked in linear time', () => quick([long('BEGIN '), long('BEGIN A PRIVATE KEY'), long('END '), long('token')], line => maskEvent({ message: line, fields: new Map(), lines: ['BEGIN PRIVATE KEY', line], stack: null })));
