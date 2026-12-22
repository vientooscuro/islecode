# Migration Safety

Diagnostics, hovers and quick fixes in SQL migration files, so a migration that passes on an empty test database does not lock, rewrite or lose a large table in production. There is no view: findings are in the editor and in Problems. Migration Safety: Check New Migrations checks every migration that is new or differs from the default branch.

Recognized: Flyway (`V`, `U`, `R__`), Liquibase formatted SQL, golang-migrate and sqlx up and down files, Prisma, Drizzle, dbmate, goose, Supabase, `db/migrate` and any `migrations` folder, plus `rscode.migrationSafety.globs`. Knex, TypeORM, Alembic, Django and Rails are read only as far as they are `.sql` files: SQL inside JavaScript, TypeScript, Python or Ruby is out of scope.

Silence a rule for one statement with a comment above it or on its line: `-- islecode: allow drop the column was never released`.
