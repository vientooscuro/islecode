'use strict';
// Paths written by somebody else.

/**
 * UNC, automounted, device and process paths. Told from the text, before any file system call: looking such a path up
 * can reach the network, on Windows with the person's credentials, or a device.
 */
function remote(file) {
	return /^[\\/]{2}/.test(file) || /^[\\/](dev|proc|net)([\\/]|$)/.test(file)
		|| (process.platform === 'win32' && file.split(/[\\/]/).some(part => /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)));
}

module.exports = { remote };
