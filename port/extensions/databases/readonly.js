'use strict';

// The first of two read-only gates for agent queries. The second is the database itself:
// a read-only transaction or connection. A doubtful statement is refused.

const reads = new Set(['select', 'with', 'values', 'table', 'show', 'describe', 'desc', 'explain']);
const writes = new Set(['insert', 'update', 'delete', 'replace', 'merge', 'create', 'execute', 'declare', 'refresh', 'for']);
const locks = new Set(['update', 'share', 'no', 'key']);
const queries = new Set(['select', 'with', 'values', 'table']);
// Functions with effects that a read-only transaction does not stop: they end or signal sessions,
// reach other servers, run SQL from a string, read server files, take locks or stall the server.
// PostgreSQL has too many to name, so whole families are refused with a short list of exceptions.
const families = /^(pg_|lo_|dblink|heap_force_|crosstab)|_to_xml|xmlschema/;
const harmless = /^pg_(size_(pretty|bytes)|(total_relation|relation|table|indexes|database|tablespace|column)_size|typeof|encoding_to_char|char_to_encoding|client_encoding|get_userbyid|(table|type|function)_is_visible|get_(\w*def|expr|serial_sequence|function_(identity_)?arguments|function_result|keywords)|backend_pid|postmaster_start_time|conf_load_time|is_in_recovery|collation_for|has_role|options_to_table|partition_(tree|root|ancestors)|describe_object|identify_object|input_is_valid|my_temp_schema|trigger_depth)$/;
const functions = {
	postgres: new Set(['set_config', 'setval', 'nextval', 'loread', 'lowrite', 'ts_stat', 'ts_rewrite', 'connectby', 'xpath_table',
		'brin_summarize_new_values', 'brin_summarize_range', 'brin_desummarize_range', 'gin_clean_pending_list']),
	mysql: new Set(['sleep', 'benchmark', 'get_lock', 'release_lock', 'release_all_locks', 'load_file', 'nextval', 'setval',
		'master_pos_wait', 'source_pos_wait', 'master_gtid_wait', 'wait_for_executed_gtid_set', 'wait_until_sql_thread_after_gtids']),
	sqlite: new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer']),
};
const mysqlFamilies = /^(sys_|spider_|group_replication_|audit_log_|keyring_|service_|version_tokens_|asynchronous_connection_failover_)/;

function harmful(name, engine) {
	if (engine === 'postgres') return functions.postgres.has(name) || (families.test(name) && !harmless.test(name));
	if (engine === 'sqlite') return functions.sqlite.has(name);
	return functions.mysql.has(name) || mysqlFamilies.test(name);
}

// PostgreSQL reads `x.name` as name(x): `('/etc/passwd'::text).pg_read_file` reads the file. After a dot
// a denied name passes only if it is one of these: the relations of pg_catalog and information_schema on
// PostgreSQL 19, and their one such column, leaving out every name that is also a function (pg_proc).
const catalogNames = new Set((
	'pg_aggregate pg_aios pg_am pg_amop pg_amproc pg_attrdef pg_attribute pg_auth_members pg_authid pg_backend_memory_contexts pg_cast ' +
	'pg_class pg_collation pg_constraint pg_conversion pg_cursors pg_database pg_db_role_setting pg_default_acl pg_depend ' +
	'pg_description pg_dsm_registry_allocations pg_enum pg_event_trigger pg_extension pg_file_settings pg_foreign_data_wrapper ' +
	'pg_foreign_server pg_foreign_table pg_group pg_index pg_indexes pg_inherits pg_init_privs pg_language pg_largeobject ' +
	'pg_largeobject_metadata pg_locks pg_matviews pg_namespace pg_opclass pg_operator pg_opfamily pg_parameter_acl pg_partitioned_table ' +
	'pg_policies pg_policy pg_prepared_statements pg_prepared_xacts pg_proc pg_publication pg_publication_namespace pg_publication_rel ' +
	'pg_publication_sequences pg_publication_tables pg_range pg_replication_origin pg_replication_origin_status pg_replication_slots ' +
	'pg_rewrite pg_roles pg_rules pg_seclabel pg_seclabels pg_sequence pg_sequences pg_settings pg_shadow pg_shdepend pg_shdescription ' +
	'pg_shmem_allocations pg_shmem_allocations_numa pg_shseclabel pg_stat_activity pg_stat_all_indexes pg_stat_all_tables ' +
	'pg_stat_archiver pg_stat_autovacuum_scores pg_stat_bgwriter pg_stat_checkpointer pg_stat_database pg_stat_database_conflicts ' +
	'pg_stat_gssapi pg_stat_io pg_stat_lock pg_stat_progress_analyze pg_stat_progress_basebackup pg_stat_progress_cluster ' +
	'pg_stat_progress_copy pg_stat_progress_create_index pg_stat_progress_repack pg_stat_progress_vacuum pg_stat_recovery ' +
	'pg_stat_recovery_prefetch pg_stat_replication pg_stat_replication_slots pg_stat_slru pg_stat_ssl pg_stat_subscription ' +
	'pg_stat_subscription_stats pg_stat_sys_indexes pg_stat_sys_tables pg_stat_user_functions pg_stat_user_indexes pg_stat_user_tables ' +
	'pg_stat_wal pg_stat_wal_receiver pg_stat_xact_all_tables pg_stat_xact_sys_tables pg_stat_xact_user_functions ' +
	'pg_stat_xact_user_tables pg_statio_all_indexes pg_statio_all_sequences pg_statio_all_tables pg_statio_sys_indexes ' +
	'pg_statio_sys_sequences pg_statio_sys_tables pg_statio_user_indexes pg_statio_user_sequences pg_statio_user_tables pg_statistic ' +
	'pg_statistic_ext pg_statistic_ext_data pg_stats pg_stats_ext pg_stats_ext_exprs pg_subscription pg_subscription_rel pg_tables ' +
	'pg_tablespace pg_timezone_abbrevs pg_transform pg_trigger pg_ts_config pg_ts_config_map pg_ts_dict pg_ts_parser pg_ts_template ' +
	'pg_type pg_user pg_user_mapping pg_user_mappings pg_username pg_views pg_wait_events').split(' '));

const space = /[ \t\n\r\f\v]+/y;
const word = /[A-Za-z_\u0080-\uffff][A-Za-z0-9_$\u0080-\uffff]*/y;
// A numeric literal as PostgreSQL and SQLite end it. What may follow it differs by version,
// so anything that runs on from it is refused.
const number = /0[xX]_?[0-9a-fA-F]+(_[0-9a-fA-F]+)*|0[bB]_?[01]+(_[01]+)*|0[oO]_?[0-7]+(_[0-7]+)*|[0-9]+(_[0-9]+)*(\.([0-9]+(_[0-9]+)*)?)?([eE][+-]?[0-9]+)?/y;
const parameter = /[0-9]+/y;
// MySQL: digits can start a name, but a decimal or an exponent ends the literal by itself.
const run = /[A-Za-z0-9_$\u0080-\uffff]+/y;
const exponent = /[0-9]+[eE][+-]?[0-9]+/y;
const fraction = /[0-9]*\.[0-9]*([eE][+-]?[0-9]+)?/y;
const identifier = /[A-Za-z0-9_$\u0080-\uffff]/;
const dollar = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

function match(pattern, text, at) {
	pattern.lastIndex = at;
	return pattern.exec(text)?.[0];
}

// `safe` marks a text of our own: it repeats at most what the query says.
const refuse = message => { throw Object.assign(Error(message), { safe: true }); };
const unfinished = () => refuse('The statement has an unfinished quote or comment.');

function tokenize(text, engine) {
	const pg = engine === 'postgres', mysql = engine === 'mysql' || engine === 'mariadb', sqlite = engine === 'sqlite';
	const tokens = [];
	let i = 0;
	// Returns the index after the closing quote. A doubled quote stays inside.
	const quoted = (from, close, escapes) => {
		for (let at = from + 1; at < text.length; at++) {
			if (escapes && text[at] === '\\') at++;
			else if (text[at] === close) {
				if (text[at + 1] !== close) return at + 1;
				at++;
			}
		}
		unfinished();
	};
	const push = (type, value, escaped) => tokens.push({ type, value, escaped, at: i });
	const ends = (at, pattern) => {
		if (pattern.test(text[at] ?? '')) refuse('A number runs into a word. Separate them with a space.');
	};
	// The token a numeric literal or a digit-leading name makes, and its end.
	const numeric = () => {
		if (!mysql) {
			// In PostgreSQL's $1.name the dot belongs to the name, not to the digits.
			const end = i + match(pg && text[i - 1] === '$' ? parameter : number, text, i).length;
			// PostgreSQL allows a dollar quote right after a number.
			ends(end, pg ? /[A-Za-z0-9_\u0080-\uffff]/ : identifier);
			return push('number'), end;
		}
		// ".5" is a number, while the dot in "t.5a" separates two names.
		const literal = match(fraction, text, i) ?? match(exponent, text, i);
		const name = match(run, text, i);
		if (literal && (literal.includes('.') ? /^[0-9]*$/.test(name ?? '') : true)) {
			ends(i + literal.length, identifier);
			return push('number'), i + literal.length;
		}
		if (/^([0-9]+|0x[0-9a-fA-F]+|0b[01]+)$/.test(name)) push('number');
		else push('word', name.toLowerCase());
		return i + name.length;
	};
	while (i < text.length) {
		const c = text[i];
		let found;
		if ((found = match(space, text, i))) i += found.length;
		// SQLite skips a byte order mark, the others read it as part of a name.
		else if (sqlite && c === '\ufeff') i++;
		// MySQL reads two dashes as a comment only before a space or a control character.
		else if ((c === '-' && text[i + 1] === '-' && (!mysql || !(text[i + 2] > ' ') || text[i + 2] === '\x7f')) || (mysql && c === '#')) {
			while (i < text.length && text[i] !== '\n' && !(pg && text[i] === '\r')) i++;
		} else if (c === '/' && text[i + 1] === '*') {
			if (mysql && (text[i + 2] === '!' || ((text[i + 2] === 'M' || text[i + 2] === 'm') && text[i + 3] === '!'))) refuse('Executable comments are not allowed.');
			let depth = 1;
			for (i += 2; depth; i++) {
				if (i >= text.length) unfinished();
				if (text[i] === '*' && text[i + 1] === '/') depth--, i++;
				else if (pg && text[i] === '/' && text[i + 1] === '*') depth++, i++;
			}
		} else if (c === '\'' || c === '"' || (c === '`' && (mysql || sqlite))) {
			// PostgreSQL continues an E'' string, escapes included, in the next literal.
			if (c === '\'' && tokens.at(-1)?.escaped) refuse('Join the string literals into one.');
			const end = quoted(i, c, mysql && c !== '`');
			push('quoted', c === '\'' ? undefined : text.slice(i + 1, end - 1).toLowerCase());
			i = end;
		} else if (c === '[' && sqlite) {
			const end = text.indexOf(']', i + 1);
			if (end < 0) unfinished();
			push('quoted', text.slice(i + 1, end).toLowerCase());
			i = end + 1;
		} else if (pg && (found = match(dollar, text, i))) {
			const end = text.indexOf(found, i + found.length);
			if (end < 0) unfinished();
			push('quoted');
			i = end + found.length;
		} else if ((c >= '0' && c <= '9') || (mysql && c === '.' && text[i + 1] >= '0' && text[i + 1] <= '9' && !identifier.test(text[i - 1] ?? '') && text[i - 1] !== '`')) {
			i = numeric();
		} else if ((found = match(word, text, i))) {
			i += found.length;
			if (pg && (found === 'e' || found === 'E') && text[i] === '\'') {
				i = quoted(i, '\'', true);
				push('quoted', undefined, true);
			} else if (pg && (found === 'u' || found === 'U') && text[i] === '&' && (text[i + 1] === '\'' || text[i + 1] === '"')) {
				refuse('Unicode escape literals and names are not allowed.');
			} else push('word', found.toLowerCase());
		} else {
			// SQLite's $name(...) variables swallow quotes. A query has no values to bind anyway.
			if (sqlite && '$@:#'.includes(c)) refuse('Parameters are not allowed.');
			push('punct', c);
			i++;
		}
	}
	return tokens;
}

const is = (token, type, value) => token?.type === type && token.value === value;
const punct = (token, value) => is(token, 'punct', value);

// The index after the parenthesis or brace that closes the one at `from`.
function skipGroup(tokens, from, open, close) {
	let depth = 0, at = from;
	do {
		if (punct(tokens[at], open)) depth++;
		else if (punct(tokens[at], close)) depth--;
		at++;
	} while (depth && at < tokens.length);
	return at;
}

// The options of EXPLAIN or DESCRIBE from `at` on: whether one of them runs the query, and where they end.
function explainedAt(tokens, at) {
	let analyze = false;
	// Each version of PostgreSQL has options of its own, so a group that is no query is one of options.
	if (punct(tokens[at], '(') && !punct(tokens[at + 1], '(') && !queries.has(tokens[at + 1]?.value)) {
		const end = skipGroup(tokens, at, '(', ')');
		analyze = tokens.slice(at, end).some(t => t.value === 'analyze' || t.value === 'analyse');
		at = end;
	}
	for (;;) {
		const value = tokens[at]?.value;
		if (value === 'analyze' || value === 'analyse') analyze = true;
		else if (value === 'format' && punct(tokens[at + 1], '=')) at += 2;
		else if (!['verbose', 'query', 'plan', 'extended', 'partitions'].includes(value)) break;
		at++;
	}
	return { analyze, at };
}

function checkExplain(tokens, from, engine) {
	const { analyze, at } = explainedAt(tokens, from);
	const next = tokens[at];
	if (punct(next, '(') || queries.has(next?.value)) return;
	// MySQL: DESCRIBE and EXPLAIN also take a table name.
	if (engine !== 'postgres' && !analyze && next && !writes.has(next.value)) return;
	refuse('Only a read query can be explained.');
}

function checkStatement(text, engine) {
	if (typeof text !== 'string' || text.includes('\0')) refuse('Enter a query.');
	let tokens = tokenize(text, engine);
	const end = tokens.findIndex(t => punct(t, ';'));
	if (end >= 0) {
		if (!tokens.slice(end).every(t => punct(t, ';'))) refuse('Run one statement at a time.');
		tokens = tokens.slice(0, end);
	}
	let at = 0;
	if (engine === 'ozma' && punct(tokens[0], '{')) {
		at = skipGroup(tokens, 0, '{', '}');
		if (punct(tokens[at], ':')) at++;
	}
	while (punct(tokens[at], '(')) at++;
	const first = tokens[at];
	if (!first) refuse('Enter a query.');
	// FunQL has no statement that writes: a SELECT is all the server's query endpoint takes.
	if (engine === 'ozma') {
		if (first.value !== 'select' && first.value !== 'with') refuse('Only a SELECT query is allowed.');
		return;
	}
	if (first.type !== 'word' || !reads.has(first.value)) refuse('Only a read query is allowed.');
	if (first.value === 'explain' || first.value === 'describe' || first.value === 'desc') checkExplain(tokens, at + 1, engine);
	tokens.forEach((token, i) => {
		const { type, value } = token, previous = tokens[i - 1], next = tokens[i + 1];
		const call = punct(next, '(') && value;
		// MySQL matches function names with a collation that ignores accents and letter variants,
		// and even reads a dotless i as an i.
		if (call && (engine === 'mysql' || engine === 'mariadb') && /[^\x00-\x7f]/.test(value)) refuse('Function names must be ASCII.');
		const attribute = engine === 'postgres' && value && punct(previous, '.') && !catalogNames.has(value);
		if ((call || attribute) && harmful(value, engine)) refuse('The function ' + value + ' is not allowed.');
		// The two schemas may only qualify a name, never stand for a table or a column of the query.
		if (engine === 'postgres' && (value === 'pg_catalog' || value === 'information_schema') && !punct(next, '.')) {
			refuse(value + ' cannot be used as a name.');
		}
		if (type !== 'word') return;
		// MySQL can put a result into session variables, which changes nothing stored.
		if (value === 'outfile' || value === 'dumpfile' || (value === 'into' && !((engine === 'mysql' || engine === 'mariadb') && punct(next, '@')))) {
			refuse('SELECT INTO is not allowed.');
		}
		// MariaDB advances a sequence.
		if (value === 'next' && next?.value === 'value' && tokens[i + 2]?.value === 'for') refuse('Sequences cannot be advanced.');
		if ((value === 'for' && locks.has(next?.value)) || (value === 'lock' && next?.value === 'in')) refuse('Row locks are not allowed.');
		// A write inside or after a WITH list. replace() and insert() are also string functions.
		if ((value === 'insert' || value === 'update' || value === 'delete' || value === 'replace' || value === 'merge')
			&& (punct(previous, '(') || punct(previous, ')')) && !(punct(next, '(') && (value === 'replace' || value === 'insert'))) {
			refuse('Data-modifying statements are not allowed.');
		}
	});
}

// MongoDB runs only find(). These operators execute JavaScript on the server.
function checkFilter(value) {
	if (!value || typeof value !== 'object') return;
	for (const [key, child] of Object.entries(value)) {
		if (key === '$where' || key === '$function' || key === '$accumulator') refuse('The operator ' + key + ' is not allowed.');
		checkFilter(child);
	}
}

// The same gate for any query text, MongoDB's EJSON filter included. Returns the refusal, if any.
function refusal(text, engine) {
	try {
		if (engine !== 'mongodb') return checkStatement(text, engine);
		let filter;
		try { filter = JSON.parse(text); } catch {}
		if (!filter || typeof filter !== 'object' || Array.isArray(filter)) refuse('Expected a JSON object.');
		checkFilter(filter);
	} catch (error) {
		return error.message;
	}
}

// Whether the statement runs the query it explains, as EXPLAIN ANALYZE and MariaDB's ANALYZE do. A person may
// ask for that, an agent has `explain`. Text that does not parse is for `refusal`.
function measures(text, engine) {
	if (engine === 'mongodb' || engine === 'ozma') return false;
	let tokens;
	try { tokens = tokenize(text, engine); } catch { return false; }
	const first = tokens[0]?.value;
	if (first === 'analyze' || first === 'analyse') return true;
	return ['explain', 'describe', 'desc'].includes(first) && explainedAt(tokens, 1).analyze;
}

// Why the driver cannot put its own EXPLAIN before this text, if so.
function unexplainable(text, engine) {
	const refused = refusal(text, engine);
	if (refused || engine === 'mongodb' || engine === 'ozma') return refused;
	if (!queries.has(firstWord(text, engine))) return 'Give the query alone, without EXPLAIN.';
}

// The words and quoted names of a query in lower case, without its string literals.
function namesIn(text, engine) {
	let tokens = [];
	try { tokens = tokenize(text, engine).filter(({ type }) => type !== 'punct'); } catch {}
	return new Set(tokens.flatMap(({ value }) => value === undefined ? [] : [value]));
}

// The listed objects whose names stand in a query. A column of the same name adds one too many, which does no harm.
function namedIn(text, engine, items) {
	const names = namesIn(text, engine);
	return items.filter(({ name }) => names.has(name.toLowerCase()));
}

// The first word of a statement, past comments and opening parentheses. For text that `refusal` passed.
function firstWord(text, engine) {
	return tokenize(text, engine).find(token => !punct(token, '('))?.value;
}

// The statement around `offset`, without its semicolon. Text that does not parse is returned whole:
// the check that follows says what is wrong with it.
function statementAt(text, offset, engine) {
	let ends;
	try { ends = tokenize(text, engine).filter(token => punct(token, ';')).map(token => token.at); } catch { return text; }
	let from = 0;
	for (const end of [...ends, text.length]) {
		const part = text.slice(from, end);
		// After the last semicolon there is often nothing but space: that is still the statement before it.
		if (offset <= end || !text.slice(end + 1).trim()) return part.trim();
		from = end + 1;
	}
	return text;
}

module.exports = { checkStatement, checkFilter, refusal, measures, unexplainable, namesIn, namedIn, firstWord, statementAt };
