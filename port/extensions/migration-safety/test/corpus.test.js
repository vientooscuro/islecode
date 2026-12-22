'use strict';
// Ordinary safe migrations: not one warning.
const test = require('node:test');
const assert = require('node:assert');
const { analyze } = require('../lib/analyze');
const { classify } = require('../lib/conventions');

const POSTGRESQL = [
	`CREATE TABLE users (
		id bigserial PRIMARY KEY,
		email text NOT NULL UNIQUE,
		team_id bigint REFERENCES teams (id) ON DELETE CASCADE,
		token uuid NOT NULL DEFAULT gen_random_uuid(),
		created_at timestamptz NOT NULL DEFAULT now(),
		CONSTRAINT users_email_lower CHECK (email = lower(email))
	);
	CREATE INDEX users_team_idx ON users (team_id);
	COMMENT ON TABLE users IS 'DROP TABLE; TRUNCATE; -- not code';`,
	"SET lock_timeout = '3s';\nALTER TABLE users ADD COLUMN nickname text;\nALTER TABLE users ADD COLUMN active boolean NOT NULL DEFAULT true;",
	"SET lock_timeout = '3s';\nALTER TABLE orders ADD CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;",
	'ALTER TABLE orders VALIDATE CONSTRAINT orders_user_fk;',
	'-- no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS orders_created_idx ON orders (created_at);',
	`CREATE OR REPLACE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $body$
	BEGIN
		UPDATE users SET seen = now();
		DELETE FROM sessions;
		RETURN NEW;
	END $body$;
	CREATE TRIGGER t BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION touch();`,
	"INSERT INTO plans (id, name) VALUES (1, 'free'), (2, 'pro') ON CONFLICT (id) DO UPDATE SET name = excluded.name;\nUPDATE plans SET price = 10 WHERE id = 2;\nDELETE FROM plans WHERE id IN (3, 4);",
	"CREATE TYPE mood AS ENUM ('ok'); CREATE TABLE IF NOT EXISTS journal (mood mood NOT NULL DEFAULT 'ok'); CREATE VIEW v AS SELECT * FROM journal; CREATE EXTENSION IF NOT EXISTS pgcrypto; GRANT SELECT ON v TO reader;",
	"DO $$ BEGIN\n IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'k') THEN CREATE TYPE k AS ENUM ('a'); END IF;\nEND $$;",
	"/* DROP TABLE users; /* nested */ TRUNCATE users; */\nSELECT E'it\\'s; DROP TABLE users;', 'a'';DROP TABLE b', \"drop table\" FROM t;\n\\echo DROP TABLE users;\nSELECT 1;",
];

const MYSQL = [
	"CREATE TABLE `users` (`id` int NOT NULL AUTO_INCREMENT, `name` varchar(100) NOT NULL DEFAULT '', PRIMARY KEY (`id`), KEY `name_idx` (`name`)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;",
	'ALTER TABLE users ADD COLUMN nickname varchar(50) NULL, ADD INDEX nickname_idx (nickname);',
	'CREATE INDEX i ON orders (created_at) ALGORITHM=INPLACE LOCK=NONE;',
	"# DROP TABLE users;\nINSERT IGNORE INTO plans VALUES (1, 'it\\'s; DROP TABLE x');\nSELECT \"truncate table; \\\" x\";",
	'DELIMITER $$\nCREATE PROCEDURE purge()\nBEGIN\n  DELETE FROM sessions;\n  TRUNCATE TABLE logs;\nEND$$\nDELIMITER ;\nSELECT 1;',
];

const SQLITE = [
	'PRAGMA foreign_keys = OFF;\nCREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, [odd name] TEXT);\nCREATE INDEX i ON t ([odd name]);',
	'CREATE TRIGGER clean AFTER DELETE ON users BEGIN DELETE FROM sessions; UPDATE stats SET n = CASE WHEN n > 0 THEN n - 1 ELSE 0 END; END;\nALTER TABLE users ADD COLUMN bio TEXT;',
];

for (const [dialect, corpus] of [['postgresql', POSTGRESQL], ['mysql', MYSQL], ['sqlite', SQLITE]]) {
	test(`safe ${dialect} migrations have no warnings`, () => {
		for (const sql of corpus) {
			const info = classify('migrations/002_change.sql', sql, sql.startsWith('-- no-transaction') ? { sqlx: true } : {});
			const found = analyze({ text: sql, info, dialect }).filter(f => f.severity === 'warning');
			assert.deepStrictEqual(found.map(f => `${f.rule}: ${f.message}`), [], sql);
		}
	});
}
