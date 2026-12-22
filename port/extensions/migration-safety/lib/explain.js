'use strict';
// The text behind a diagnostic's code. Lock names and versions were checked on PostgreSQL 14, MySQL 8.4 and MariaDB 11.8.

const RULES = {
	'index-concurrently': {
		title: 'Index Built Without CONCURRENTLY',
		lock: 'CREATE INDEX takes a SHARE lock and REINDEX or DROP INDEX an ACCESS EXCLUSIVE lock. Writes (and for the latter two, reads) wait until the statement and its transaction end.',
		version: 'All PostgreSQL versions. CONCURRENTLY is not available on a partitioned parent: index each partition first.',
		safe: 'Use CONCURRENTLY outside a transaction. A failed concurrent build leaves an invalid index: drop it before retrying.',
	},
	'concurrently-in-transaction': {
		title: 'CONCURRENTLY Inside a Transaction',
		lock: 'PostgreSQL refuses CREATE, DROP and REINDEX CONCURRENTLY, and VACUUM, inside a transaction block, so the migration fails. Several statements sent as one query are a transaction block too.',
		version: 'All PostgreSQL versions.',
		safe: 'Put the statement in a migration of its own that runs without a transaction. Flyway also needs flyway.postgresql.transactional.lock=false, or the build waits on Flyway\'s own lock.',
	},
	'volatile-default': {
		title: 'New Column That Rewrites the Table',
		lock: 'ADD COLUMN takes ACCESS EXCLUSIVE, blocking reads and writes. A volatile default, a serial or identity column or a stored generated column rewrites every row and index while it is held.',
		version: 'PostgreSQL 11 and later add a column with a constant or stable default (such as now()) without a rewrite; older versions rewrite for any default.',
		safe: 'Add the column without a default, set the default in a second statement (it applies to new rows only) and backfill old rows in batches.',
	},
	'add-not-null': {
		title: 'NOT NULL Column Without a Default',
		lock: 'Existing rows would hold NULL, so the statement fails on any table that is not empty.',
		version: 'All versions.',
		safe: 'Give the column a constant default, or add it nullable, backfill in batches and set NOT NULL afterwards.',
	},
	'set-not-null': {
		title: 'SET NOT NULL Scans the Table',
		lock: 'SET NOT NULL takes ACCESS EXCLUSIVE and reads every row to prove there is no NULL; reads and writes wait for the whole scan.',
		version: 'PostgreSQL 12 and later skip the scan when a validated CHECK (column IS NOT NULL) exists.',
		safe: 'ADD CONSTRAINT ... CHECK (column IS NOT NULL) NOT VALID, then VALIDATE CONSTRAINT in a later transaction (writes continue), then SET NOT NULL and drop the check.',
	},
	'column-type': {
		title: 'Column Type Change That Rewrites the Table',
		lock: 'ALTER COLUMN TYPE takes ACCESS EXCLUSIVE. Unless the old values are already valid bytes for the new type, every row and index is rewritten while reads and writes wait.',
		version: 'No rewrite: varchar(n) to a longer varchar or to text, varchar or text to unbounded varchar, numeric to a higher precision with the same scale or to unbounded numeric, and timestamp to timestamptz when the session time zone is UTC (PostgreSQL 12+).',
		safe: 'Add a new column, write both from the application, backfill in batches, switch reads and drop the old column in a later release.',
	},
	'constraint-not-valid': {
		title: 'Constraint Validated While Locked',
		lock: 'ADD FOREIGN KEY takes SHARE ROW EXCLUSIVE on both tables (writes wait) and ADD CHECK takes ACCESS EXCLUSIVE (reads and writes wait), while every existing row is checked.',
		version: 'NOT VALID works in all supported versions; a NOT VALID foreign key on a partitioned referencing table needs PostgreSQL 18.',
		safe: 'Add the constraint NOT VALID, commit, then VALIDATE CONSTRAINT: validation takes SHARE UPDATE EXCLUSIVE, which lets reads and writes continue.',
	},
	'unique-without-index': {
		title: 'Unique Constraint Built While Locked',
		lock: 'ADD PRIMARY KEY or UNIQUE builds its index under ACCESS EXCLUSIVE: reads and writes wait for the whole build.',
		version: 'All PostgreSQL versions. A primary key also sets NOT NULL, which scans unless the columns already are NOT NULL.',
		safe: 'CREATE UNIQUE INDEX CONCURRENTLY first, then ADD CONSTRAINT ... USING INDEX.',
	},
	'rename': {
		title: 'Rename While Old Code Runs',
		lock: 'The rename itself is instant, but every query from the running version that names the old table or column fails from this moment until the new code is everywhere.',
		version: 'All databases.',
		safe: 'Add the new name beside the old one (a new column or a view), move the code over, and remove the old name in a later release.',
	},
	'drop': {
		title: 'Data Dropped',
		lock: 'The data is gone once this commits, and the running version that still reads it fails. No down migration brings the rows back.',
		version: 'All databases.',
		safe: 'Release code that no longer reads or writes it first, take a backup, and drop in a later migration.',
	},
	'truncate': {
		title: 'Table Emptied',
		lock: 'TRUNCATE removes every row and takes an exclusive lock that blocks reads and writes.',
		version: 'All databases. In MySQL it also commits the open transaction and cannot be rolled back.',
		safe: 'Delete the rows you mean to remove in batches, or keep this to tables no running code reads.',
	},
	'rewrite-table': {
		title: 'Whole Table Rewritten Under an Exclusive Lock',
		lock: 'VACUUM FULL and CLUSTER copy the table under ACCESS EXCLUSIVE: reads and writes wait until the copy and its indexes are built.',
		version: 'All PostgreSQL versions.',
		safe: 'Use pg_repack or pg_squeeze outside the migration, or plain VACUUM, which does not block.',
	},
	'refresh-concurrently': {
		title: 'Materialized View Locked While Refreshing',
		lock: 'REFRESH MATERIALIZED VIEW takes ACCESS EXCLUSIVE on the view: every query of it waits until the refresh ends.',
		version: 'CONCURRENTLY needs a unique index on the view and a view that already has data.',
		safe: 'REFRESH MATERIALIZED VIEW CONCURRENTLY keeps the view readable.',
	},
	'unbatched-write': {
		title: 'Mass Write Without Batches',
		lock: 'One UPDATE or DELETE keeps a row lock on everything it touches until commit, writes that much WAL or undo at once and delays replicas. After a schema change in the same transaction it also keeps that change\'s table lock for its whole run.',
		version: 'All databases.',
		safe: 'Backfill in batches by key range, committing between them, from a job or a migration without a transaction.',
	},
	'lock-timeout': {
		title: 'No Lock Timeout',
		lock: 'A strong lock waits behind any long query, and every query that arrives after it waits behind the lock request: one slow report stops the whole table.',
		version: 'All PostgreSQL versions.',
		safe: 'SET lock_timeout before the statement, so the migration gives up instead of queueing everyone, then retry it.',
	},
	'enum-in-transaction': {
		title: 'New Enum Value Used in the Same Transaction',
		lock: 'PostgreSQL rejects a use of an enum value added by the open transaction ("unsafe use of new value"), so the migration fails.',
		version: 'Before PostgreSQL 12, ALTER TYPE ... ADD VALUE cannot run in a transaction at all.',
		safe: 'Add the value in one migration and use it in the next.',
	},
	'multiple-locks': {
		title: 'Strong Locks on Several Tables',
		lock: 'Each lock is held until commit, so both tables stay blocked for the whole migration, and application transactions that take them in the other order deadlock with it.',
		version: 'All PostgreSQL versions.',
		safe: 'Change one table per migration, or per transaction.',
	},
	'mysql-blocking-alter': {
		title: 'ALTER TABLE That Blocks Writes',
		lock: 'This change cannot run INSTANT or INPLACE with concurrent writes: the server copies the table, or takes a shared lock, and writes wait until it ends.',
		version: 'MySQL 8.0 and 8.4. MariaDB 11.2 and later copy online for most changes; replicas still lag by the length of the copy.',
		safe: 'State ALGORITHM=INPLACE, LOCK=NONE so the statement fails instead of blocking, or change the table with pt-online-schema-change or gh-ost.',
	},
	'mysql-implicit-commit': {
		title: 'Half-Applied on Failure',
		lock: 'MySQL and MariaDB commit before and after every DDL statement, so a transaction does not protect this migration: when a later statement fails, the earlier ones stay and a rerun fails on them.',
		version: 'All versions; MySQL 8 makes each statement atomic, not the migration.',
		safe: 'One schema change per migration, or statements that can run again (IF EXISTS, IF NOT EXISTS).',
	},
	'mysql-charset': {
		title: 'Character Set Conversion',
		lock: 'CONVERT TO CHARACTER SET rewrites every text column; a change of character set copies the table and writes wait. Indexed columns may also exceed the key length in utf8mb4.',
		version: 'MySQL and MariaDB. A change of collation alone can run INPLACE.',
		safe: 'Convert with pt-online-schema-change or gh-ost, one table at a time.',
	},
	'down-missing': {
		title: 'No Down Migration',
		lock: 'A failed deploy cannot be rolled back with the tool; someone has to write the reverse by hand under pressure.',
		version: 'Tools with down migrations.',
		safe: 'Add the reverse, or state why there is none with an allow comment.',
	},
	'down-data': {
		title: 'Down Migration and Data',
		lock: 'A down migration restores structure, not rows. Dropping something this migration did not create destroys data on rollback.',
		version: 'All databases.',
		safe: 'Undo only what the up migration did, and keep the old data until the release is settled.',
	},
	'edited-migration': {
		title: 'Committed Migration Edited',
		lock: 'Databases that already ran the old text never run the new one. Flyway, Liquibase, Prisma, sqlx and Drizzle also compare checksums or hashes and may refuse to start.',
		version: 'Files that exist on the default branch.',
		safe: 'Restore the file and add a new migration with the change.',
	},
	'duplicate-version': {
		title: 'Duplicate Migration Version',
		lock: 'Two migrations with one version: the tool refuses to run, or applies only one of them.',
		version: 'Tools that order migrations by version.',
		safe: 'Give the newer migration the next free version.',
	},
	'migration-order': {
		title: 'Order Between New Migrations',
		lock: 'On a fresh database the files run in version order, so a statement that needs a later file fails; a version below what the default branch already has is skipped or refused by tools that track the last one.',
		version: 'Tools that order migrations by version.',
		safe: 'Renumber the new file so it sorts after what it depends on.',
	},
	'allow-without-reason': {
		title: 'Allow Comment Without a Reason',
		lock: 'The rule is silenced, but the next reader cannot tell why it was safe.',
		version: 'This extension.',
		safe: 'Write the reason after the rule: -- islecode: allow drop the column was never released.',
	},
};

module.exports = { RULES };
