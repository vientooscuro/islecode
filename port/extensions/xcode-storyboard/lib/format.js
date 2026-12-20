'use strict';
// How Interface Builder writes what it writes, so an edit looks like Xcode's: ids as `abc-de-fgh`, numbers without a
// trailing `.0` except zero, a rect with its keys in the order x, y, width, height.
const { randomInt } = require('node:crypto');

const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const ID = /^[A-Za-z0-9]{3}-[A-Za-z0-9]{2}-[A-Za-z0-9]{3}$/;

/** A fresh id not in `used` (a Set that gains it). `pick(n)` is the random source of a test. */
function newId(used, pick = randomInt) {
	for (let attempt = 0; attempt < 1000; attempt++) {
		const part = length => Array.from({ length }, () => ALPHABET[pick(ALPHABET.length)]).join('');
		const id = `${part(3)}-${part(2)}-${part(3)}`;
		if (!used.has(id)) {
			used.add(id);
			return id;
		}
	}
	throw new Error('No free id');
}

/** 0 is `0.0`, an integer has no fraction, anything else is its shortest decimal. Not a number: undefined. */
function ibNumber(value) {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return undefined;
	}
	return value === 0 ? '0.0' : String(value);
}

const rectAttrs = ({ x, y, width, height }) => [['x', ibNumber(x)], ['y', ibNumber(y)], ['width', ibNumber(width)], ['height', ibNumber(height)]];

const isId = value => typeof value === 'string' && ID.test(value);

module.exports = { newId, ibNumber, rectAttrs, isId };
