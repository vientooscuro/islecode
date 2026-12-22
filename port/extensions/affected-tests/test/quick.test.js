'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { swiftTargets } = require('../lib/targets');

test('a hostile package manifest is read in linear time', () => quick([long('.target(name: "'), long('.target('), long('.target(name: "a"), ')], swiftTargets));
