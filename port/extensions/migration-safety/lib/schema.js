'use strict';
// What earlier statements tell about later ones: column types, checks that prove NOT NULL, tables that are new.

const { scan } = require('./tokenize');
const { parse } = require('./parse');

function emptySchema() {
	return { columns: new Map(), checks: new Map(), proven: new Set() };
}

/** The columns a CHECK proves to hold no NULL: its expression is exactly `column IS NOT NULL`. */
function notNullColumn(check) {
	const tokens = check?.filter(t => t.v !== '(' && t.v !== ')');
	return tokens?.length === 4 && tokens[1].u === 'IS' && tokens[2].u === 'NOT' && tokens[3].u === 'NULL' ? tokens[0].v.toLowerCase() : undefined;
}

function learn(schema, op) {
	if (op.op === 'createTable') {
		for (const column of op.columns) schema.columns.set(`${op.table.base}.${column.name}`, column.type);
		return;
	}
	if (op.op !== 'alterTable') return;
	const table = op.table.base;
	for (const action of op.actions) {
		if (action.kind === 'addColumn') for (const column of action.columns) schema.columns.set(`${table}.${column.name}`, column.type);
		else if (action.kind === 'alterType') schema.columns.set(`${table}.${action.column}`, action.type);
		else if (action.kind === 'modify') schema.columns.set(`${table}.${action.renamed ?? action.column}`, action.definition.type);
		else if (action.kind === 'addConstraint' && action.constraint.type === 'check') {
			const column = notNullColumn(action.constraint.check);
			if (!column) continue;
			const key = `${table}.${column}`;
			if (action.constraint.notValid) schema.checks.set(`${table}.${action.constraint.name}`, key);
			else schema.proven.add(key);
		} else if (action.kind === 'validate') {
			const key = schema.checks.get(`${table}.${action.name}`);
			if (key) schema.proven.add(key);
		}
	}
}

function learnText(schema, text, dialect) {
	for (const statement of scan(text, dialect).statements) learn(schema, parse(statement));
}

module.exports = { emptySchema, learn, learnText, notNullColumn };
