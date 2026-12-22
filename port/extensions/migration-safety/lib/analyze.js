'use strict';
// The rules over one migration file. Pure: the other files reach it as `schema`, `pair` and `extra` findings.

const { scan } = require('./tokenize');
const { parse } = require('./parse');
const { segments, leaveTransaction, compareVersions, TOOL_NAMES } = require('./conventions');
const { emptySchema, learn } = require('./schema');
const { classifyAction } = require('./mysql');
const { RULES } = require('./explain');

const DDL = new Set(['createTable', 'createIndex', 'alterTable', 'dropTable', 'dropIndex', 'dropSchema', 'renameTables', 'truncate']);
const VOLATILE = /^(?:random|gen_random_uuid|uuid_generate_v1|uuid_generate_v1mc|uuid_generate_v4|uuidv4|uuidv7|clock_timestamp|timeofday|nextval|gen_random_bytes)$/i;
const LOCKING = new Set(['index-concurrently', 'volatile-default', 'set-not-null', 'column-type', 'constraint-not-valid', 'unique-without-index',
	'rename', 'drop', 'truncate', 'rewrite-table', 'refresh-concurrently']);
const ALLOW = /^islecode:\s*allow\s+([\w-]+)\s*(.*)$/i;

const quote = name => /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
const identifier = parts => parts.join('_').replace(/\W+/g, '_').slice(0, 63);

/** 'safe', 'timezone', 'depends' (the old type decides) or 'rewrite'. */
function typeChange(from, to, using, column) {
	if (using) {
		const words = using.filter(t => t.v !== '(' && t.v !== ')');
		const plain = words[0]?.v.toLowerCase() === column && (words.length === 1 || words[1].v === '::');
		if (!plain) return 'rewrite';
	}
	const unbounded = !to.args.length;
	if (!from) return !to.array && (to.base === 'text' || to.base === 'varchar' || to.base === 'numeric') ? 'depends' : 'rewrite';
	if (from.array !== to.array) return 'rewrite';
	if (from.base === to.base && from.args.join() === to.args.join()) return 'safe';
	if (from.array) return 'rewrite';
	const length = type => type.args.length ? Number(type.args[0]) : Infinity;
	if (from.base === 'varchar' && to.base === 'text') return 'safe';
	if (from.base === 'text' && to.base === 'varchar') return unbounded ? 'safe' : 'rewrite';
	if (from.base === to.base && (to.base === 'varchar' || to.base === 'varbit')) return length(to) >= length(from) ? 'safe' : 'rewrite';
	if (from.base === 'numeric' && to.base === 'numeric') {
		return unbounded || (from.args.length && length(to) >= length(from) && (to.args[1] ?? '0') === (from.args[1] ?? '0')) ? 'safe' : 'rewrite';
	}
	if (from.base === 'cidr' && to.base === 'inet') return 'safe';
	if ((from.base === 'timestamp' && to.base === 'timestamptz') || (from.base === 'timestamptz' && to.base === 'timestamp')) return 'timezone';
	return 'rewrite';
}

/** Whether a write touches a bounded set of rows. */
function bounded({ where, limit }) {
	if (limit) return true;
	return !!where?.some((token, i) => {
		if (token.u === 'BETWEEN') return true;
		if (!/(?:^|_)id$/i.test(token.v)) return false;
		const next = where[i + 1];
		if (next?.v === '=') return where[i + 2]?.t === 'number' || where[i + 2]?.t === 'string';
		return next?.u === 'IN' && where[i + 2]?.v === '(' && where[i + 3]?.u !== 'SELECT';
	});
}

/** A condition made of NULL and inequality tests only is what a backfill writes. */
const backfill = where => !!where?.some(t => t.u === 'IS' || t.v === '<>' || t.v === '!=')
	&& !where.some(t => t.v === '=' || t.v === '<' || t.v === '>' || t.u === 'IN' || t.u === 'LIKE');

/** What a list of statements creates, adds and drops, to judge the other direction. */
function effects(statements) {
	const result = { created: new Set(), added: new Set(), dropped: new Map(), droppedColumns: new Map() };
	for (const statement of statements) {
		const op = parse(statement);
		if (op.op === 'createTable') result.created.add(op.table.base);
		else if (op.op === 'dropTable') for (const t of op.tables) result.dropped.set(t.base, statement);
		else if (op.op === 'renameTables') for (const p of op.pairs) result.created.add(p.to?.base);
		else if (op.op === 'alterTable') {
			for (const a of op.actions) {
				if (a.kind === 'addColumn') for (const c of a.columns) result.added.add(`${op.table.base}.${c.name}`);
				else if (a.kind === 'dropColumn') result.droppedColumns.set(`${op.table.base}.${a.column}`, statement);
				else if (a.kind === 'renameTable') result.created.add(a.to?.base);
				else if (a.kind === 'renameColumn') result.added.add(`${op.table.base}.${a.to}`);
				else if (a.kind === 'modify' && a.renamed) result.added.add(`${op.table.base}.${a.renamed}`);
			}
		}
	}
	return result;
}

/** Findings on a down migration, judged against what `up` did. */
function downData(statements, up, report) {
	for (const statement of statements) {
		const op = parse(statement);
		const at = (message, severity) => report('down-data', severity, statement, message);
		if (op.op === 'dropTable') {
			for (const t of op.tables) if (!up.created.has(t.base)) at(`The down migration drops ${t.base}, which the up migration did not create: rolling back destroys its data.`, 'warning');
		} else if (op.op === 'createTable' && up.dropped.has(op.table.base)) {
			at(`This recreates ${op.table.base} empty: the rows the up migration dropped do not come back.`, 'information');
		} else if (op.op === 'alterTable') {
			for (const a of op.actions) {
				if (a.kind === 'dropColumn' && !up.added.has(`${op.table.base}.${a.column}`) && !up.created.has(op.table.base)) {
					at(`The down migration drops ${op.table.base}.${a.column}, which the up migration did not add: rolling back destroys its data.`, 'warning');
				} else if (a.kind === 'addColumn') {
					for (const c of a.columns) {
						if (up.droppedColumns.has(`${op.table.base}.${c.name}`)) at(`This adds ${op.table.base}.${c.name} back empty: its data was dropped by the up migration.`, 'information');
					}
				}
			}
		}
	}
}

/**
 * `file` is { text, info, dialect, versions: { postgresql, mariadb }, outside, schema, pair, projectLockTimeout }.
 * Returns findings { rule, severity, start, end, message, table?, fix? } with offsets into the text.
 */
function analyze(file) {
	const { text, info, dialect, versions = {} } = file;
	const pg = dialect === 'postgresql';
	const mariadb = dialect === 'mariadb';
	const mysql = mariadb || dialect === 'mysql';
	const pgVersion = Number(versions.postgresql) || 15;
	const mariaOnline = mariadb && compareVersions(versions.mariadb ?? '10.11', '11.2') >= 0;
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const scanned = scan(text, dialect);
	const parts = segments(info, scanned, file.outside);
	const schema = file.schema ?? emptySchema();
	const created = new Set();
	const addedColumns = new Set();
	const findings = [];
	const windows = new Map();
	{
		let from = 0;
		for (const statement of scanned.statements) {
			const newline = text.indexOf('\n', statement.end);
			const to = newline < 0 ? text.length : newline;
			windows.set(statement.start, { from, to });
			from = to;
		}
	}
	let statement;
	let owner;
	const report = (rule, severity, at, message, more) => {
		const finding = { rule, severity, start: at.start, end: at.end, message, ...more };
		findings.push(finding);
		if (pg && !adopted && !lockTimeout && LOCKING.has(rule)) finding.noLockTimeout = true;
		windows.has(owner) && (finding.window = windows.get(owner));
		return finding;
	};

	let lockTimeout = false;
	// Without lock_timeout anywhere the advice is a habit the project does not have: the other hovers carry it.
	const adopted = file.projectLockTimeout || scanned.statements.some(s => { const op = parse(s); return op.op === 'set' && op.name === 'lock_timeout'; });
	let timeoutReported = false;
	let fkChecksOff = false;
	let tx;
	const newTx = open => ({ open, strong: new Map(), enums: new Set(), pairReported: false });
	const isNew = name => !!name && (created.has(name.key) || created.has(name.base));
	const create = name => { if (name) { created.add(name.key); created.add(name.base); } };

	const after = s => {
		const semi = text.indexOf(';', s.end);
		return s.terminated && semi >= 0 ? { at: semi + 1, closed: true } : { at: s.end, closed: false };
	};
	const insertAfter = (s, lines) => {
		const { at, closed } = after(s);
		return { start: at, end: at, text: `${closed ? '' : ';'}${eol}${lines.join(eol)}` };
	};
	const lineStart = at => text.lastIndexOf('\n', at - 1) + 1;
	/** Lines that must run in a later transaction: live when each statement commits by itself. */
	const later = lines => tx.open ? ['-- Move these to the next migration, so the lock above is released first:', ...lines.map(l => `-- ${l}`)] : lines;
	// Parsed once per segment: asked for every finding, which must not cost the whole file each time.
	const shapes = new Map();
	const shape = segment => {
		let found = shapes.get(segment);
		if (!found) {
			const ops = segment.statements.map(statement => ({ statement, op: parse(statement).op }));
			found = { work: ops.filter(o => o.op !== 'set'), begins: ops.some(o => o.op === 'begin') };
			shapes.set(segment, found);
		}
		return found;
	};
	/** Edits that let `s` run outside a transaction, or undefined when the tool cannot do that here. */
	const outsideTransaction = (segment, s) => {
		if (!tx.open) return [];
		const { work, begins } = shape(segment);
		if (work.length > 1 || (work.length && work[0].statement !== s) || segment.transaction === 'implicit' || begins) return undefined;
		const edit = leaveTransaction(info, segment, text);
		return edit ? [edit] : undefined;
	};

	/** A lock that blocks an existing table until the transaction ends. */
	const strong = (table, at, referenced) => {
		if (!pg || !table || isNew(table)) return;
		if (adopted && !lockTimeout && !timeoutReported) {
			timeoutReported = true;
			const line = lineStart(statement.start);
			report('lock-timeout', 'information', at, `This waits for a strong lock on ${table.base} without lock_timeout; queries queue behind it.`,
				{ table: table.key, fix: { title: 'Set lock_timeout Before This Statement', edits: [{ start: line, end: line, text: `SET lock_timeout = '5s';${eol}` }] } });
		}
		// A foreign key locks the table it points at too; that alone is not a second change.
		if (referenced || !tx.open || tx.strong.has(table.base)) return;
		tx.strong.set(table.base, true);
		if (tx.strong.size > 1 && !tx.pairReported) {
			tx.pairReported = true;
			report('multiple-locks', 'information', at, `This transaction holds strong locks on ${[...tx.strong.keys()].join(' and ')} until it commits.`, { table: table.key });
		}
	};

	const concurrent = (segment, at) => {
		if (!tx.open) return;
		const why = segment.transaction === 'implicit' ? `${TOOL_NAMES[info.tool]} sends the file as one query, which is a transaction`
			: segment.transaction === 'always' ? `${TOOL_NAMES[info.tool]} runs this migration in a transaction` : 'it is inside BEGIN';
		const edits = outsideTransaction(segment, statement);
		report('concurrently-in-transaction', 'warning', at, `CONCURRENTLY fails here: ${why}.${edits ? '' : ' Move it to a migration of its own that runs without a transaction.'}`,
			edits?.length ? { fix: { title: 'Run This Migration Without a Transaction', edits } } : undefined);
	};

	const buildIndex = (segment, op) => {
		const table = op.table;
		if (op.concurrently) return concurrent(segment, statement);
		if (isNew(table)) return;
		if (pg) {
			const edits = outsideTransaction(segment, statement);
			const keyword = statement.tokens.find(t => t.u === 'INDEX');
			report('index-concurrently', 'warning', statement, `Building this index blocks every write to ${table.base} until it finishes.${edits ? '' : ' CONCURRENTLY needs a migration of its own that runs without a transaction.'}`, {
				table: table.key,
				fix: edits && { title: 'Build the Index CONCURRENTLY', edits: [{ start: keyword.end, end: keyword.end, text: ' CONCURRENTLY' }, ...edits] },
			});
			strong(table, statement);
		} else if (mysql && (op.special || op.algorithm === 'COPY' || op.lock === 'SHARED' || op.lock === 'EXCLUSIVE') && op.lock !== 'NONE') {
			report('mysql-blocking-alter', 'warning', statement, `Writes to ${table.base} wait while this index is built${op.special ? `: a ${op.special} index takes a shared lock` : ''}.`, { table: table.key });
		}
	};

	const drop = (name, what, at, more) => report('drop', 'warning', at, `Dropping ${what} destroys its data, and code still reading it fails.`, { table: name.key, ...more });

	const postgresAction = (segment, op, action) => {
		const table = op.table;
		const written = text.slice(table.start, table.end);
		const single = op.actions.length === 1;
		const fresh = isNew(table);
		if (action.kind === 'addColumn' && !fresh) {
			for (const column of action.columns) {
				const serial = /^(?:small|big)?serial$/.test(column.type?.base ?? '');
				const call = column.default?.find((t, i) => VOLATILE.test(t.v) && column.default[i + 1]?.v === '(');
				const why = serial || column.identity ? 'a sequence value is written into every row'
					: column.generated === 'stored' ? 'the generated value is stored in every row'
						: call ? `${call.v}() is volatile`
							: column.default && pgVersion < 11 ? 'PostgreSQL before 11 writes the default into every row' : undefined;
				if (why) {
					let fix;
					if (single && action.columns.length === 1 && column.type && column.default && !serial) {
						const type = text.slice(column.type.start, column.type.end);
						const value = text.slice(column.default[0].start, column.default.at(-1).end);
						const name = quote(column.name);
						fix = {
							title: 'Add the Column First, Then Set the Default',
							edits: [
								{ start: statement.start, end: statement.end, text: `ALTER TABLE ${written} ADD COLUMN ${name} ${type};${eol}ALTER TABLE ${written} ALTER COLUMN ${name} SET DEFAULT ${value}` },
								insertAfter(statement, [`-- Backfill existing rows in batches${column.notNull ? ', then set NOT NULL' : ''}.`]),
							],
						};
					}
					report('volatile-default', 'warning', action, `Adding ${column.name} rewrites ${table.base} under an exclusive lock: ${why}.`, { table: table.key, fix });
				} else if ((column.notNull || column.primary) && !column.default) {
					report('add-not-null', 'warning', action, `Adding ${column.name} as NOT NULL without a default fails when ${table.base} has rows.`, { table: table.key });
				}
				if (column.references) {
					if (column.default) report('constraint-not-valid', 'warning', action, `The foreign key on ${column.name} is checked against every row while writes wait.`, { table: table.key });
					strong(column.references.table, action, true);
				}
				if (column.check) report('constraint-not-valid', 'warning', action, `The CHECK on ${column.name} is verified over ${table.base} under an exclusive lock.`, { table: table.key });
				if (column.unique || column.primary) report('unique-without-index', 'warning', action, `The index for ${column.name} is built under an exclusive lock on ${table.base}.`, { table: table.key });
			}
		} else if (action.kind === 'setNotNull' && !fresh) {
			const key = `${table.base}.${action.column}`;
			if (!schema.proven.has(key) || pgVersion < 12) {
				const name = quote(identifier([table.base, action.column, 'not_null']));
				const column = quote(action.column);
				const fix = single && pgVersion >= 12 ? {
					title: 'Prove It With a CHECK NOT VALID First',
					edits: [
						{ start: statement.start, end: statement.end, text: `ALTER TABLE ${written} ADD CONSTRAINT ${name} CHECK (${column} IS NOT NULL) NOT VALID` },
						insertAfter(statement, later([`ALTER TABLE ${written} VALIDATE CONSTRAINT ${name};`, `ALTER TABLE ${written} ALTER COLUMN ${column} SET NOT NULL;`, `ALTER TABLE ${written} DROP CONSTRAINT ${name};`])),
					],
				} : undefined;
				report('set-not-null', 'warning', action, `SET NOT NULL reads all of ${table.base} under an exclusive lock.`, { table: table.key, fix });
			}
		} else if (action.kind === 'alterType' && !fresh && action.type && !addedColumns.has(`${table.base}.${action.column}`)) {
			const from = schema.columns.get(`${table.base}.${action.column}`);
			const kind = typeChange(from, action.type, action.using, action.column);
			const to = text.slice(action.type.start, action.type.end);
			if (kind === 'rewrite') {
				report('column-type', 'warning', action, `Changing ${action.column}${from ? ` from ${from.base}` : ''} to ${to} rewrites ${table.base} and its indexes under an exclusive lock.`, { table: table.key });
			} else if (kind === 'timezone') {
				report('column-type', 'information', action, `This rewrites ${table.base} unless the migration's session time zone is UTC (PostgreSQL 12+).`, { table: table.key });
			} else if (kind === 'depends') {
				report('column-type', 'information', action, `The current type of ${action.column} is not in these migrations. Changing it to ${to} rewrites ${table.base} unless it only widens (varchar to longer varchar or text, numeric to higher precision).`, { table: table.key });
			}
		} else if (action.kind === 'addConstraint' && !fresh) {
			const { type, notValid, usingIndex, name, columns = [], start } = action.constraint;
			if ((type === 'fk' || type === 'check') && !notValid) {
				const given = name ?? identifier([table.base, ...(type === 'fk' ? columns : []), type === 'fk' ? 'fkey' : 'check']);
				const edits = [{ start: statement.end, end: statement.end, text: ' NOT VALID' }, insertAfter(statement, later([`ALTER TABLE ${written} VALIDATE CONSTRAINT ${quote(given)};`]))];
				if (!name) edits.unshift({ start, end: start, text: `CONSTRAINT ${quote(given)} ` });
				const blocked = type === 'fk' ? 'writes to both tables wait' : 'reads and writes wait';
				report('constraint-not-valid', 'warning', action, `Every row of ${table.base} is checked while ${blocked}.`,
					{ table: table.key, fix: single ? { title: 'Add NOT VALID and Validate Separately', edits } : undefined });
			} else if ((type === 'pk' || type === 'unique') && usingIndex === undefined) {
				const given = name ?? identifier([table.base, ...(type === 'pk' ? ['pkey'] : [...columns, 'key'])]);
				const edits = single && columns.length ? outsideTransaction(segment, statement) : undefined;
				const keyword = type === 'pk' ? 'PRIMARY KEY' : 'UNIQUE';
				report('unique-without-index', 'warning', action, `ADD ${keyword} builds its index under an exclusive lock on ${table.base}.`, {
					table: table.key,
					fix: edits && {
						title: 'Build the Index CONCURRENTLY, Then Attach It',
						edits: [{ start: statement.start, end: statement.end, text: `CREATE UNIQUE INDEX CONCURRENTLY ${quote(given)} ON ${written} (${columns.map(quote).join(', ')});${eol}ALTER TABLE ${written} ADD CONSTRAINT ${quote(given)} ${keyword} USING INDEX ${quote(given)}` }, ...edits],
					},
				});
			} else if (type === 'exclude') {
				report('unique-without-index', 'warning', action, `ADD EXCLUDE builds its index under an exclusive lock on ${table.base}; it cannot be prebuilt.`, { table: table.key });
			}
			if (type === 'fk') strong(action.constraint.refTable, action, true);
		}
		// VALIDATE takes SHARE UPDATE EXCLUSIVE, which blocks neither reads nor writes.
		if (action.kind !== 'validate') strong(table, action);
	};

	const mysqlAlter = (op) => {
		const table = op.table;
		if (isNew(table)) return;
		const value = kind => op.actions.find(a => a.kind === kind)?.value;
		const algorithm = value('algorithm');
		const lock = value('lock');
		// With these the server refuses rather than blocks.
		if (algorithm === 'INSTANT' || algorithm === 'NOCOPY' || lock === 'NONE') return;
		const forced = algorithm === 'COPY' ? 'ALGORITHM=COPY copies the table'
			: lock === 'SHARED' || lock === 'EXCLUSIVE' ? `LOCK=${lock} holds that lock` : undefined;
		let worst;
		const rank = { locked: 3, copy: 2, maybe: 1 };
		for (const action of op.actions) {
			const found = action.kind === 'convertCharset' ? undefined : classifyAction(action, { table, schema, fkChecksOff, actions: op.actions, mariadb });
			if (found && (!worst || rank[found.level] > rank[worst.level])) worst = { ...found, action };
		}
		for (const action of op.actions) {
			if (action.kind === 'convertCharset') {
				report('mysql-charset', 'warning', action, `Converting ${table.base} to ${action.charset} rewrites its text columns${mariaOnline ? '' : ' while writes wait'}.`, { table: table.key });
			}
		}
		if (!worst && !forced) return;
		const fix = !algorithm && !lock ? { title: 'Fail Instead of Blocking (ALGORITHM=INPLACE, LOCK=NONE)', edits: [{ start: statement.end, end: statement.end, text: ', ALGORITHM=INPLACE, LOCK=NONE' }] } : undefined;
		const online = !forced && worst.level === 'copy' && mariaOnline;
		const why = forced ?? worst.why;
		report('mysql-blocking-alter', online || (!forced && worst.level === 'maybe') ? 'information' : 'warning', worst?.action ?? statement,
			online ? `${why}; MariaDB ${versions.mariadb} copies online, so writes continue but replicas lag.` : `Writes to ${table.base} wait: ${why}.`, { table: table.key, fix });
	};

	const apply = (segment, op, nested) => {
		switch (op.op) {
			case 'createTable':
				create(op.table);
				for (const column of op.columns) if (column.references?.table) strong(column.references.table, statement, true);
				break;
			case 'createIndex':
				buildIndex(segment, op);
				break;
			case 'alterTable':
				for (const action of op.actions) {
					const table = op.table;
					if (action.kind === 'dropColumn' && !isNew(table) && !addedColumns.has(`${table.base}.${action.column}`)) {
						drop(table, `column ${table.base}.${action.column}`, action);
					} else if (action.kind === 'renameColumn' && !isNew(table)) {
						report('rename', 'information', action, `Code still using ${table.base}.${action.column} fails once it is renamed to ${action.to}.`, { table: table.key });
					} else if (action.kind === 'modify' && action.renamed && !isNew(table)) {
						report('rename', 'information', action, `Code still using ${table.base}.${action.column} fails once it is renamed to ${action.renamed}.`, { table: table.key });
					} else if (action.kind === 'renameTable' && action.to) {
						if (isNew(table)) create(action.to);
						else report('rename', 'information', action, `Code still using ${table.base} fails once it is renamed to ${action.to.base}.`, { table: table.key });
					}
					if (pg) postgresAction(segment, op, action);
					if (action.kind === 'addColumn') for (const column of action.columns) addedColumns.add(`${table.base}.${column.name}`);
				}
				if (mysql) mysqlAlter(op);
				break;
			case 'renameTables':
				for (const { from, to } of op.pairs) {
					if (isNew(from)) create(to);
					else report('rename', 'information', statement, `Code still using ${from.base} fails once it is renamed to ${to?.base}.`, { table: from.key });
				}
				break;
			case 'dropTable':
				for (const table of op.tables) {
					if (!isNew(table)) { drop(table, `table ${table.base}`, statement); strong(table, statement); }
				}
				break;
			case 'dropSchema':
				if (op.name) drop(op.name, `${op.name.base} and everything in it`, statement);
				break;
			case 'truncate':
				for (const table of op.tables) {
					if (isNew(table)) continue;
					report('truncate', 'warning', statement, `TRUNCATE removes every row of ${table.base} and blocks reads and writes.`, { table: table.key });
					strong(table, statement);
				}
				break;
			case 'dropIndex':
				if (!pg) break;
				if (op.concurrently) concurrent(segment, statement);
				else if (!created.size) {
					const keyword = statement.tokens.find(t => t.u === 'INDEX');
					const edits = outsideTransaction(segment, statement);
					report('index-concurrently', 'information', statement, `DROP INDEX locks the index's table against reads and writes, briefly once it gets the lock.`,
						{ fix: edits && { title: 'Drop the Index CONCURRENTLY', edits: [{ start: keyword.end, end: keyword.end, text: ' CONCURRENTLY' }, ...edits] } });
				}
				break;
			case 'reindex':
				if (!pg) break;
				if (op.concurrently) concurrent(segment, statement);
				else report('index-concurrently', 'warning', statement, 'REINDEX blocks writes, and reads through the index, until it finishes.');
				break;
			case 'vacuum':
				if (!pg) break;
				if (op.full) report('rewrite-table', 'warning', statement, 'VACUUM FULL copies the table under an exclusive lock.', { table: op.table?.key });
				if (tx.open) report('concurrently-in-transaction', 'warning', statement, 'VACUUM cannot run inside a transaction, so the migration fails.');
				break;
			case 'cluster':
				if (pg) report('rewrite-table', 'warning', statement, 'CLUSTER copies the table under an exclusive lock.', { table: op.table?.key });
				break;
			case 'refresh': {
				if (!pg || isNew(op.table) || op.noData) break;
				if (op.concurrently) break;
				const keyword = statement.tokens.find(t => t.u === 'VIEW');
				report('refresh-concurrently', 'warning', statement, `Queries of ${op.table?.base} wait until the refresh ends.`,
					{ table: op.table?.key, fix: { title: 'Refresh CONCURRENTLY', edits: [{ start: keyword.end, end: keyword.end, text: ' CONCURRENTLY' }] } });
				strong(op.table, statement);
				break;
			}
			case 'update':
			case 'delete': {
				// A loop in a DO block is how batching is written.
				if (nested || isNew(op.table)) break;
				const verb = op.op.toUpperCase();
				const held = tx.strong.size && !bounded(op) ? [...tx.strong.keys()].join(' and ') : undefined;
				const more = { table: op.table.key };
				if (!op.where && !op.limit) report('unbatched-write', 'warning', statement, `${verb} without WHERE touches every row of ${op.table.base} in one transaction.`, more);
				else if (held) report('unbatched-write', 'warning', statement, `This ${verb} runs while the transaction blocks ${held}.`, more);
				else if (!bounded(op) && backfill(op.where)) report('unbatched-write', 'information', statement, `This backfills ${op.table.base} in one transaction; on a large table, write in batches.`, more);
				break;
			}
			case 'addEnumValue':
				if (!pg || !tx.open) break;
				if (pgVersion < 12) report('enum-in-transaction', 'warning', statement, 'PostgreSQL before 12 cannot add an enum value inside a transaction.');
				else tx.enums.add(op.value);
				break;
			case 'set':
				if (op.name === 'lock_timeout') lockTimeout = !/^0\D*$|^default$/i.test(op.value ?? '');
				else if (op.name === 'foreign_key_checks') fkChecksOff = op.value === '0' || /^off$/i.test(op.value ?? '');
				break;
			case 'begin':
				tx = newTx(true);
				break;
			case 'commit':
				tx = newTx(false);
				break;
			case 'do': {
				if (!pg || !op.body) break;
				for (const inner of scan(op.body.v, dialect, op.body.inner).statements) {
					const at = inner.tokens.findIndex(t => t.u === 'ALTER' || t.u === 'CREATE' || t.u === 'DROP' || t.u === 'TRUNCATE');
					if (at < 0) continue;
					const found = { ...inner, tokens: inner.tokens.slice(at), start: inner.tokens[at].start };
					const outer = statement;
					statement = found;
					const length = findings.length;
					apply(segment, parse(found), true);
					statement = outer;
					// Edits planned for a top level statement would break the block.
					for (const finding of findings.slice(length)) delete finding.fix;
				}
				break;
			}
		}
	};

	const up = [];
	const down = [];
	for (const segment of parts) {
		if (segment.direction === 'down') { down.push(...segment.statements); continue; }
		up.push(...segment.statements);
		tx = newTx(segment.transaction !== 'none');
		let unsafe = false;
		let halfReported = false;
		for (const current of segment.statements) {
			statement = current;
			owner = current.start;
			const op = parse(current);
			if (tx.enums.size) {
				const used = current.tokens.find(t => t.t === 'string' && tx.enums.has(t.v));
				if (used) report('enum-in-transaction', 'warning', used, `'${used.v}' was added by this transaction and cannot be used before it commits.`);
			}
			const ddl = DDL.has(op.op) || op.ddl;
			const writes = op.op === 'update' || op.op === 'delete' || op.op === 'insert';
			const target = op.table ?? op.tables?.[0];
			if (mysql && unsafe && !halfReported && (ddl || writes) && !(target && isNew(target))) {
				halfReported = true;
				report('mysql-implicit-commit', 'information', current, 'If this statement fails, the schema changes above stay applied: DDL commits on its own here.');
			}
			apply(segment, op, false);
			learn(schema, op);
			if (ddl && !current.tokens.some(t => t.u === 'EXISTS') && !(op.op === 'alterTable' && isNew(op.table))) unsafe = true;
		}
	}

	owner = undefined;
	const firstUp = up[0];
	if (info.direction !== 'down') {
		if (info.tool === 'dbmate' || info.tool === 'goose') {
			if (firstUp && !down.length) report('down-missing', 'information', firstUp.tokens[0], `This migration has no ${info.tool === 'dbmate' ? '-- migrate:down' : '-- +goose Down'} statements.`);
		} else if (info.tool === 'liquibase' && parts.some(p => p.rollback)) {
			for (const part of parts) if (!part.rollback && part.statements[0]) report('down-missing', 'information', part.statements[0].tokens[0], 'This changeset has no --rollback, unlike the others in the file.');
		}
	}
	const reverse = info.direction === 'down' ? scanned.statements : down;
	if (reverse.length) {
		const forward = info.direction === 'down' ? file.pair : up;
		if (forward) downData(reverse, effects(forward), (rule, severity, at, message) => {
			owner = windows.has(at.start) ? at.start : undefined;
			report(rule, severity, at, message);
		});
	}
	return allow(findings.concat(file.extra ?? []), scanned.comments);
}

/** Drops what an `islecode: allow` comment covers and hints at comments without a reason. */
function allow(findings, comments) {
	const allows = [];
	for (const comment of comments) {
		const found = ALLOW.exec(comment.text);
		if (found) allows.push({ ...comment, rule: found[1].toLowerCase(), reason: found[2].trim() });
	}
	if (!allows.length) return findings;
	// A finding about the whole file has no window: a comment anywhere covers it.
	const kept = findings.filter(f => !allows.some(a => a.rule === f.rule && (!f.window || (a.start >= f.window.from && a.start <= f.window.to))));
	for (const a of allows) {
		if (!a.reason && a.rule in RULES) kept.push({ rule: 'allow-without-reason', severity: 'hint', start: a.start, end: a.end, message: `Say why ${a.rule} is safe here.` });
	}
	return kept;
}

module.exports = { analyze, typeChange };
