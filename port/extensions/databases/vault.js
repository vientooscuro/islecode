'use strict';

// Passwords the user asked to remember, in the editor's secret storage. Each belongs to one
// address and account in one project on this computer: neither a profile edited to name another
// server nor another folder with the same profile gets it.

const { createHash } = require('node:crypto');

// What a login reaches, as an opaque name.
const addressOf = ({ engine, host, port, user, database, authSource, tls, path, paths, username }, scope = '') => createHash('sha256')
	.update(JSON.stringify([scope, engine, host, port, user, database, authSource, tls, path, paths, ...username ? [username] : []].map(value => value ?? null))).digest('hex');

// `scope` is a random name of the project, kept outside of it.
function create(secrets, scope) {
	const keyOf = profile => 'password:' + addressOf(profile, scope);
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

// A login of a person at an OAuth server has a password and maybe a client secret. They travel and
// are kept as one string; every other login is its password alone.
const pack = (profile, password, secret) => profile.username ? JSON.stringify({ password, ...secret && { secret } }) : password;

// Every secret in that string, as typed and as JSON writes it, to keep them out of messages. The
// longest goes first, so that no part of one is left.
function secretsOf(profile, password) {
	let secrets = password ? [password] : [];
	if (profile?.username) {
		try { secrets = Object.values(JSON.parse(password)).filter(value => typeof value === 'string' && value); } catch {}
	}
	return [...new Set(secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]))].sort((a, b) => b.length - a.length);
}

module.exports = { create, addressOf, pack, secretsOf };
