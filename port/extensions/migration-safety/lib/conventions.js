'use strict';
// Which files are migrations, in which order they run, and what runs them in one transaction.

// A dashed date is not a version: several migrations of one day share it.
const NUMBERED = /^(?!\d{4}-\d\d-)(\d+)[_-]/;

/** Whether a version is comparable: '1.10' sorts after '1.9' and '002' equals '2'. */
function versionKey(version) {
	return version.split(/[._]/).map(part => part.replace(/^0+(?=\d)/, ''));
}

function compareVersions(a, b) {
	const x = versionKey(a);
	const y = versionKey(b);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const p = x[i] ?? '0';
		const q = y[i] ?? '0';
		if (p !== q) return p.length - q.length || (p < q ? -1 : 1);
	}
	return 0;
}

/** The brace-free forms of a glob, at most 64. */
function expand(glob) {
	const open = glob.indexOf('{');
	if (open < 0) return [glob];
	let depth = 0;
	let from = open + 1;
	const choices = [];
	for (let i = open; i < glob.length; i++) {
		if (glob[i] === '{') depth++;
		else if (glob[i] === '}' && !--depth) {
			choices.push(glob.slice(from, i));
			const result = [];
			for (const choice of choices) {
				for (const form of expand(glob.slice(0, open) + choice + glob.slice(i + 1))) if (result.length < 64) result.push(form);
			}
			return result;
		} else if (glob[i] === ',' && depth === 1) {
			choices.push(glob.slice(from, i));
			from = i + 1;
		}
	}
	return [glob];
}

/** One brace-free glob against a path, in time proportional to the product of their lengths. */
function matches(glob, path) {
	// reached[i]: the pattern so far matches the first i characters.
	let reached = new Uint8Array(path.length + 1);
	reached[0] = 1;
	for (let g = 0; g < glob.length; g++) {
		const next = new Uint8Array(path.length + 1);
		const c = glob[g];
		if (c === '*') {
			const deep = glob[g + 1] === '*';
			const folders = deep && glob[g + 2] === '/';
			g += folders ? 2 : deep ? 1 : 0;
			let open = 0;
			for (let i = 0; i <= path.length; i++) {
				// `**/` is nothing, or anything that ends with a slash.
				if (folders) next[i] = reached[i] || (open && path[i - 1] === '/') ? 1 : 0;
				open = reached[i] || (open && (deep || path[i - 1] !== '/')) ? 1 : 0;
				if (!folders) next[i] = open;
			}
		} else {
			for (let i = 0; i < path.length; i++) if (reached[i] && (c === '?' ? path[i] !== '/' : path[i] === c)) next[i + 1] = 1;
		}
		reached = next;
	}
	return reached[path.length] === 1;
}

/** A glob over a workspace-relative path: `**`, `*`, `?` and `{a,b}`. */
function matchGlob(glob, path) {
	return glob.length <= 256 && path.length <= 1024 && expand(glob).some(form => matches(form, path));
}

/** The tool a file says it is written for, from its first lines. */
function marker(head) {
	if (/^\s*--\s*liquibase formatted sql/i.test(head)) return 'liquibase';
	if (/^--\s*\+goose\s+Up/im.test(head)) return 'goose';
	if (/^--\s*migrate:up/im.test(head)) return 'dbmate';
	return undefined;
}

/**
 * The migration a path is, or undefined. `hints.sqlx` and `hints.drizzle` come from the project's files,
 * `head` is the start of the text, `globs` are the person's own.
 * `group` is the folder whose versions must be unique, `id` what sorts inside it.
 */
function classify(path, head = '', hints = {}, globs = []) {
	if (!/\.sql$/i.test(path)) return undefined;
	const parts = path.split('/');
	const file = parts[parts.length - 1];
	const dirs = parts.slice(0, -1);
	const dir = dirs.join('/');
	const parent = dirs[dirs.length - 1] ?? '';
	const info = (tool, more) => ({ tool, path, dir, group: dir, direction: undefined, version: NUMBERED.exec(file)?.[1], name: file, ...more });
	const reversible = /^(.*)\.(up|down)\.sql$/i.exec(file);
	const direction = reversible?.[2].toLowerCase();

	if (file === 'migration.sql' && dirs.at(-2) === 'migrations' && NUMBERED.test(parent)) {
		return info('prisma', { group: dirs.slice(0, -1).join('/'), version: NUMBERED.exec(parent)[1], name: parent });
	}
	if (parent === 'migrations' && dirs.at(-2) === 'supabase') return info('supabase');
	const marked = marker(head);
	if (marked) return info(marked);
	const flyway = /^([VU])(\d[\d._]*?)__.+\.sql$/.exec(file);
	if (flyway) return info('flyway', { version: flyway[2].replace(/_/g, '.'), direction: flyway[1] === 'U' ? 'down' : 'up' });
	if (/^R__.+\.sql$/.test(file) && /migration|flyway/i.test(dir)) return info('flyway', { version: undefined, repeatable: true });
	const inMigrations = dirs.some(part => /^(?:migrations?|migrate|changelogs?)$/i.test(part));
	if (hints.drizzle) return info('drizzle');
	if (hints.sqlx && inMigrations) return info('sqlx', { direction });
	if (reversible && NUMBERED.test(file)) return info('golang-migrate', { direction });
	if (parent === 'migrate' && dirs.at(-2) === 'db' && NUMBERED.test(file)) return info('rails');
	if (inMigrations) return info('generic', { direction });
	if (globs.some(glob => matchGlob(glob, path))) return info('generic', { direction });
	return undefined;
}

const DIRECTIVES = {
	dbmate: { up: /^migrate:up\b/i, down: /^migrate:down\b/i, outside: /\btransaction:false\b/i },
	goose: { up: /^\+goose\s+Up\b/i, down: /^\+goose\s+Down\b/i, outside: /^\+goose\s+NO\s+TRANSACTION\b/i },
};

/**
 * Splits a file into the pieces that run on their own. Each is { direction, transaction, statements, rollback },
 * transaction being 'always', 'implicit' (several statements sent as one query) or 'none'.
 * `outside` says the tool's configuration already takes the file out of its transaction.
 */
function segments(info, { statements, comments }, outside = false) {
	const tool = info.tool;
	const one = (direction, transaction) => ({ direction, transaction, statements, comments, rollback: false });
	const wrapped = {
		flyway: 'always', sqlx: 'always', dbmate: 'always', goose: 'always', drizzle: 'always', supabase: 'always', liquibase: 'always',
		'golang-migrate': statements.length > 1 ? 'implicit' : 'none',
		prisma: statements.length > 1 ? 'implicit' : 'none',
	}[tool] ?? 'none';
	const direction = info.direction ?? 'up';
	// Flyway itself runs a script of only non-transactional statements outside a transaction.
	if (tool === 'flyway') {
		const work = statements.filter(s => s.tokens[0].u !== 'SET');
		if (work.length && work.every(s => s.tokens.some(t => t.u === 'CONCURRENTLY' || t.u === 'VACUUM') && s.tokens[0].u !== 'REFRESH')) outside = true;
	}
	if (tool === 'sqlx' && comments.some(c => /^no-transaction\b/i.test(c.text) && c.start < (statements[0]?.start ?? Infinity))) outside = true;
	const directives = DIRECTIVES[tool];
	if (!directives && tool !== 'liquibase') return [one(direction, outside ? 'none' : wrapped)];
	if (directives) {
		const result = [];
		const marks = [];
		let without = outside;
		for (const comment of comments) {
			const which = directives.up.test(comment.text) ? 'up' : directives.down.test(comment.text) ? 'down' : undefined;
			if (which) marks.push({ at: comment.start, direction: which, without: tool === 'dbmate' && directives.outside.test(comment.text) });
			else if (tool === 'goose' && directives.outside.test(comment.text)) without = true;
		}
		if (!marks.length) return [one(direction, without ? 'none' : wrapped)];
		for (const [i, mark] of marks.entries()) {
			const end = marks[i + 1]?.at ?? Infinity;
			result.push({
				direction: mark.direction, transaction: without || mark.without ? 'none' : wrapped, at: mark.at, rollback: false,
				statements: statements.filter(s => s.start >= mark.at && s.start < end), comments,
			});
		}
		return result;
	}
	const sets = comments.filter(c => /^changeset\s/i.test(c.text));
	const rollbacks = comments.filter(c => /^rollback\b/i.test(c.text));
	if (!sets.length) return [one('up', wrapped)];
	return sets.map((set, i) => {
		const end = sets[i + 1]?.start ?? Infinity;
		return {
			direction: 'up', at: set.start, comments, transaction: /\brunInTransaction\s*:\s*false\b/i.test(set.text) ? 'none' : wrapped,
			rollback: rollbacks.some(c => c.start > set.start && c.start < end),
			statements: statements.filter(s => s.start >= set.start && s.start < end),
		};
	});
}

/** The edit that takes a segment out of the tool's transaction, or undefined when the tool has no such switch. */
function leaveTransaction(info, segment, text) {
	const lineEnd = at => { const end = text.indexOf('\n', at); return end < 0 ? text.length : end - (text[end - 1] === '\r' ? 1 : 0); };
	if (info.tool === 'sqlx') return { start: 0, end: 0, text: '-- no-transaction\n' };
	if (info.tool === 'goose') return { start: 0, end: 0, text: '-- +goose NO TRANSACTION\n' };
	if (segment.at === undefined) return undefined;
	if (info.tool === 'dbmate') return { start: lineEnd(segment.at), end: lineEnd(segment.at), text: ' transaction:false' };
	if (info.tool === 'liquibase') return { start: lineEnd(segment.at), end: lineEnd(segment.at), text: ' runInTransaction:false' };
	return undefined;
}

const TOOL_NAMES = {
	flyway: 'Flyway', liquibase: 'Liquibase', 'golang-migrate': 'golang-migrate', prisma: 'Prisma Migrate', drizzle: 'Drizzle', sqlx: 'sqlx',
	dbmate: 'dbmate', goose: 'goose', supabase: 'Supabase', rails: 'The migration runner', generic: 'The migration runner',
};

module.exports = { classify, segments, leaveTransaction, compareVersions, matchGlob, TOOL_NAMES };
