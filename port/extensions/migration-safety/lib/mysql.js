'use strict';
// Which ALTER TABLE clauses MySQL and MariaDB cannot run beside writes, as probed on MySQL 8.4 and MariaDB 11.8.

const same = (a, b) => a.base === b.base && a.array === b.array && a.args.join() === b.args.join();

/** VARCHAR grows in place only while its length prefix keeps its size; utf8mb4 needs two bytes from 64 characters. */
function growsInPlace(from, to) {
	if (from.base !== 'varchar' || to.base !== 'varchar') return false;
	const a = Number(from.args[0]);
	const b = Number(to.args[0]);
	return b >= a && (b < 64 || a >= 256);
}

/** { level: 'copy' | 'locked' | 'maybe', why }, or undefined when writes continue. `copy` is online on MariaDB 11.2+. */
function classifyAction(action, { table, schema, fkChecksOff, actions, mariadb }) {
	if (action.kind === 'addColumn') {
		for (const column of action.columns) {
			if (column.autoIncrement) return { level: 'locked', why: 'adding an AUTO_INCREMENT column takes a shared lock' };
			if (column.generated === 'stored') return { level: 'copy', why: 'adding a STORED generated column copies the table' };
			if (column.default?.some(t => /^(?:uuid|rand)$/i.test(t.v))) return { level: 'copy', why: 'a non-deterministic default copies the table' };
		}
		return undefined;
	}
	if (action.kind === 'addConstraint') {
		const { type, special } = action.constraint;
		if (type === 'fk' && !fkChecksOff) return { level: 'copy', why: 'ADD FOREIGN KEY copies the table while foreign_key_checks is on' };
		if (type === 'check') return { level: 'copy', why: 'ADD CHECK copies the table' };
		if (special) return { level: 'locked', why: `a ${special} index takes a shared lock` };
		return undefined;
	}
	if (action.kind === 'dropPrimaryKey') {
		const replaced = actions.some(a => a.kind === 'addConstraint' && a.constraint.type === 'pk');
		return replaced ? undefined : { level: 'copy', why: 'dropping the primary key without adding one copies the table' };
	}
	if (action.kind === 'engine' && action.engine?.toLowerCase() !== 'innodb') return { level: 'copy', why: 'changing the storage engine copies the table' };
	if (action.kind === 'modify') {
		const to = action.definition.type;
		if (!to) return undefined;
		const from = schema.columns.get(`${table.base}.${action.column}`);
		if (!from) return { level: 'maybe', why: `changing the type of ${action.column} copies the table; only nullability, the default or some VARCHAR growth run in place` };
		if (same(from, to) || growsInPlace(from, to)) return undefined;
		// MariaDB also grows VARCHAR across the prefix boundary in place.
		if (mariadb && from.base === 'varchar' && to.base === 'varchar' && Number(to.args[0]) >= Number(from.args[0])) return undefined;
		return { level: 'copy', why: `changing ${action.column} from ${from.base} to ${to.base} copies the table` };
	}
	return undefined;
}

module.exports = { classifyAction, growsInPlace };
