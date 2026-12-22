'use strict';
const { test } = require('node:test');
const { quick, long } = require('../../agent-workspace/test/quick');
const { describe } = require('../lib/names');

test('a hostile command line is named in linear time', () => quick([long('php '), long('flask '), long('/MacOS/')], text => describe(text, text)));
