'use strict';

// Passwords the user asked to remember, in the editor's secret storage. Each belongs to one
// address and account: a profile edited to name another server never gets it.

const { createHash } = require('node:crypto');

const keyOf = ({ engine, host, port, user, database, authSource, tls }) => 'password:' + createHash('sha256')
	.update(JSON.stringify([engine, host, port, user, database, authSource, tls].map(value => value ?? null))).digest('hex');

function create(secrets) {
	let removing = Promise.resolve();
	return {
		// A locked or missing Keychain only means that the password is asked for.
		async get(profile) {
			if (!profile.remember) return;
			await removing;
			try { return await secrets?.get(keyOf(profile)); } catch { return; }
		},
		async keep(profile, password) {
			try { await secrets?.store(keyOf(profile), password); } catch { return false; }
			return !!secrets;
		},
		forget(profile) {
			return removing = removing.then(() => secrets?.delete(keyOf(profile))).then(() => {}, () => {});
		},
	};
}

module.exports = { create };
