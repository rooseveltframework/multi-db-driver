## Install

First mark your desired database drivers as dependencies in your app.

List of currently-supported database drivers:

- [mariadb](https://www.npmjs.com/package/mariadb) for MariaDB.
- [mysql2](https://www.npmjs.com/package/mysql2) for MySQL.
- [pg](https://www.npmjs.com/package/pg) for PostgreSQL.
- [@electric-sql/pglite](https://www.npmjs.com/package/@electric-sql/pglite) for PGlite.
- [better-sqlite3](https://www.npmjs.com/package/better-sqlite3) for SQLite.

Then mark the `multi-db-driver` npm package as a dependency in your app as well. Multi-DB Driver is generally designed to work with recent versions of each supported database driver. Older versions and newer versions are likely to work too, but we do not test every combination. If you find a version that doesn't work, please open an issue.

Then you can configure Multi-DB Driver and connect to your database.

## Connect to a database using Multi-DB Driver

```javascript
const db = await require('multi-db-driver')(config)
```

If you do not supply a `config` object in the constructor, Multi-DB Driver will attempt to load your config from either a `.multi-db-config.json` or `.multi-db-driver-config.json` file that should most commonly be placed in the root directory of your app.

Multi-DB Driver will look for that file in up to 3 directories: the one your app is run from, then the 2 above it. You can change this behavior by setting the `MULTI_DB_DRIVER_CONFIG_FILE_SEARCH_ATTEMPTS` environment variable to a number other than 3.

If you want to set a location for the config file manually, then set the `MULTI_DB_DRIVER_CONFIG_LOCATION` environment variable to the absolute path on your filesystem to where your config is.

If a config file cannot be loaded, such as because it is not valid JSON, your app logs an error and continues without it. The CLI scripts and `multiDb.setup()` stop instead.

It is recommended that you add `.multi-db-config.json` and/or `.multi-db-driver-config.json` to your .gitignore as well because they will typically contain database credentials.

See "Configuration" for information about how to set up a Multi-DB Driver config.

### Sharing one connection across your app

`require('multi-db-driver')(config)` makes a new connection every time you call it. To make one that every file in your app can use, without passing `db` around, call `connect()` once, as your app starts:

```javascript
await require('multi-db-driver').connect(config)
```

Then use it in any other file by requiring the module:

```javascript
const db = require('multi-db-driver')

async function findUser (name) {
  const { rows } = await db.query('select * from users where name = ?', [name])
  return rows[0]
}
```

`db.query()`, `db.transaction()`, `db.migrate()`, and `db.migrationStatus()` work as described below, and `db.endConnection()` closes the connection, such as when your app exits.

- `connect()` takes the same config as above and returns the same kind of `db` object, for when you need something else from it, such as `db.postgres.pool`. It throws if it cannot connect, so that your app does not start without its database.
- A query made while it is still connecting waits for it. A query made before you call `connect()` throws.
- There can only be one shared connection at a time, so calling `connect()` again throws until you end the first one. To use a second database, connect to it with `require('multi-db-driver')(config)` and pass its `db` object to the files that need it.
- To test code that uses it without a database, replace `query` with a function of your own, such as with [Node.js's mocks](https://nodejs.org/api/test.html#mocking): `t.mock.method(db, 'query', async () => ({ rows: [] }))`.

## Performing database queries

A query that fails throws, so catch it where you have something better to do than let it fail, such as telling someone what went wrong. See `throwOnError` in the [configuration docs](./CONFIGURATION.md) for resolving to `{ error }` instead.

The below examples show how to use Multi-DB Driver to query your database(s) from the simplest usage to the most complex, demonstrating how this module focuses on adding complexity only when needed as a progressive enhancement atop simpler, more concise syntax.

### Example of one universal query that works with any database you set in your config

```javascript
const simpleQuery = await db.query('select * from some_table')
```

This usage is basically as concise as any standalone database driver would be, except it will work with any database that uses the same SQL syntax for this specific query and similar basic ones.

### Universal query but with parameters

```javascript
const noNormalizingNeeded = await db.query('select * from some_table where something = ?', ['some value'])
```

The second argument is optional if you don't need params.

### Universal query with parameters and a callback function for post-processing

```javascript
const normalizedDataUniversalQuery = await db.query('select * from some_table where something = ?', ['some value'], function (db, result) {
  switch (db) {
    case 'mysql':
      // do stuff if it was a mysql query
      return result
    default:
      // do stuff if it was a query to any other kind of database
      return result
  }
})
```

The third argument is optional if you don't need a post-processing function.

The post-processing function is useful if you need to call out specific post-processing behaviors for certain databases.

### Default query with special query for a specific database

```javascript
const normalizedDataMultipleQueries = await db.query(

// queries object
{
  default: 'select * from some_table where something = ?',
  mysql: 'some mysql-specific version of the query where something = ?'
},

// values array
['some value'],

// postprocess function
function (db, result) {
  switch (db) {
    case 'mysql':
      // do stuff if it was a mysql query
      return result
    default:
      // do stuff if it was any other kind of query
      return result
  }
})
```

This supplies an object instead of a string to the query argument.

It also combines all the other above features too, showing a maximally featureful and flexible version of the query method.

By default Multi-DB Driver will rewrite the query under the hood to use `$1` instead of `?` for queries being executed against PostgreSQL and PGlite. Only the placeholders are changed, and a query already written with `$1` style placeholders is left untouched. You can disable this behavior by setting `questionMarkParamsForPostgres` to `false` in your Multi-DB Driver config, or by setting `disableQuestionMarkParamsForPostgres` to `true` at the query level in the query object.

### Running a query once for each row

To run the same query for many rows, such as to insert all of them, supply an array of rows as the values:

```javascript
await db.query('insert into users (id, name) values (?, ?)', [
  [1, 'someone'],
  [2, 'someone else']
])
```

The query runs once for each row in one transaction, so if it fails for one of them, none of them are inserted. If the query returns rows, such as with PostgreSQL's `returning`, the result's `rows` has all of them.

- A row can also be an object, whose values are used in order. SQLite uses them by name instead, so its query needs `@id` and `@name` in place of each `?`.
- Values count as rows when every one of them is an array or a plain object, and the query is not a `select`. To supply a single array or object as a value, such as for a PostgreSQL `text[]` or `jsonb` column, put it in a row of its own: `[[['a', 'b']]]`.

### Transactions

To run several queries as one transaction, which are committed together or not at all, pass a function to `db.transaction()`. It is called with a `tx` whose `query()` runs each query on the same connection. The transaction is committed once the function resolves, and rolled back if it throws, and `db.transaction()` resolves to what the function returned.

```javascript
const newId = await db.transaction(async tx => {
  const { rows } = await tx.query('insert into orders (customer) values (?) returning id', ['someone'])
  await tx.query('update customers set orders = orders + 1 where name = ?', ['someone'])
  return rows[0].id
})
```

Unlike passing an array of rows to `db.query()`, the queries can be different statements, and each can use what the ones before it returned.

A query in a transaction always throws when it fails, whatever `throwOnError` says, since that is what stops the rest of the transaction. The transaction then rolls back, and `db.transaction()` throws the error, or resolves to `{ error }` with `throwOnError` off.

`tx.query()` takes the same query and params as `db.query()`, against your default database. SQLite has only the one connection, so a query run outside the transaction while it is open would be part of it. Keep other queries from running while a SQLite transaction is open.

## CLI scripts

This module also comes with a `cli.js` file to automate common database setup and teardown tasks. It will load your Multi-DB Driver config and connect to the database using the `adminConfig` to perform these tasks.

The `cli.js` file supports the following commands:

- `cli.js --create`: Creates the user and database specified in your config, dropping them first, then runs your config's `schema` against it, if it has one, and your config's `migrations`, if it has any.
- `cli.js --destroy`: Drops the user and database specified in your config.
- `cli.js --migrate`: Runs each of your [migrations](#migrations) that your database has not had yet, as the regular user.
- `cli.js --migration-status`: Lists your migrations and says which of them your database has had.
- `cli.js --file file.sql`: Executes the SQL statements in the specified SQL file against your database, as the regular user. A PostgreSQL, MySQL, or MariaDB file is loaded with `psql` or `mysql` when they are in your PATH, which can load what only they can, such as the `COPY ... FROM stdin` that `pg_dump` writes, and is run through the driver otherwise. A PostgreSQL or PGlite file runs in one transaction, so if one of its statements fails, none of it is loaded.
- `cli.js --dump-schema path/to/schema.sql`: Dumps the connected database's schema to specified SQL file path. The folder has to exist already.
- `cli.js --dump-data path/to/schema.sql`: Dumps the connected database's schema and data to specified SQL file path. The folder has to exist already. A PostgreSQL dump leaves out the `\restrict` lines that `pg_dump` 17.6 and newer write, so that older versions of `psql` can load it too, and leaves out who owns each table and who else can use it, so that any user can load it. A MySQL dump leaves out GTIDs, so that it can be loaded back into the same server, and column statistics.

For the dump commands to work, you will need to ensure `pg_dump`, `mysqldump`, or `sqlite3` is in your PATH, depending on which database you use. PGlite databases cannot be dumped.

A command that fails exits with a code of 1.

### Options

- Skip the prompts with `--yes`.
- Empty your database before `--file` loads a file into it with `--replace`, such as to put it back as it was in a dump. If the file cannot be loaded, the database is left as it was, except in MariaDB and MySQL, which cannot undo dropping its tables.
- Run the statements in a PostgreSQL file one by one with `--no-transaction`, for a file with one that cannot be in a transaction, such as `create index concurrently`. This needs `psql`.
- Keep a PostgreSQL dump's owners and permissions with `--keep-owner`, such as when more than one user can use your database. Only an admin or the same user can load it then.
- Suppress logs and warnings with `--suppress-logs`.
- Suppress errors with `--suppress-errors`.
- Enable verbose logging with `--enable-verbose`.

### Integrating the CLI scripts into your app

It is recommended that you create npm scripts in your app's package.json file to run those commands. Example usage of those scripts if you create them would look something like this:

- `npm run create-db`: Executes `node [...]/cli.js --create`.
- `npm run destroy-db`: Executes `node [...]/cli.js --destroy`.
- `npm run migrate`: Executes `node [...]/cli.js --migrate`.
- `npm run db-file -- file.sql`: Executes `node [...]/cli.js --file file.sql`.
- `npm run db-schema-dump -- path/to/schema.sql`: Executes `node [...]/cli.js --dump-schema path/to/schema.sql`.
- `npm run db-data-dump -- path/to/schema.sql`: Executes `node [...]/cli.js --dump-data path/to/schema.sql`.

Replace the `[...]` part in the above examples with the path to where your copy of this module resides, e.g. in `node_modules`, lib, `git_modules`, or wherever it happens to be in your app.

## Setting up a database from a script

`multiDb.setup(params)` does what the CLI scripts do, from a script of your own, such as one that sets up more than one database, or backs one up before a deploy. It takes the same params as `multiDb(params)`, and works on your default database. The steps that need an admin connect with your `adminConfig`, guessing others when those cannot connect, as the CLI scripts do, the first time one of them is taken. Loading and dumping use your `config`, and need no admin, so a script that only does those, such as one backing up a database during a deploy, never connects as one:

```javascript
const multiDb = require('multi-db-driver')
const setup = await multiDb.setup(config)
await setup.createUser() // the user in your config, with its password
await setup.createDatabase() // your config's database, owned by that user
await setup.load('db/seed.sql')
await setup.dump('backups/before-deploy.sql')
await setup.close()
```

Every step is safe to run again: creating a user or a database that is there already leaves it be, apart from setting the user's password or the database's owner to the one given, and dropping one that is not there does nothing.

- `setup.createUser({ user, password })`: Creates a user, or sets the password of one that is there. Defaults to the user and password in your `config`.
- `setup.createDatabase({ database, owner })`: Creates a database owned by the user given, and lets that user create things in it. Defaults to the database and user in your `config`.
- `setup.dropDatabase(database)`: Drops a database, closing any connections to it first. Defaults to your `config`'s.
- `setup.dropUser(user)`: Drops a user. Defaults to your `config`'s.
- `setup.userExists(user)` and `setup.databaseOwner(database)`: Whether a user is there, and who owns a database, or `null` when it is not there. Only PostgreSQL databases have an owner, so any other database that is there is `true`.
- `setup.load(file, { database, credentials, replace, transaction })`: Runs the SQL in a file against a database, as the user in `credentials`, which defaults to your `config`. See `cli.js --file` for how. Set `replace` to `true` to empty the database first, as `--replace` does, or `transaction` to `false` to do what `--no-transaction` does.
- `setup.dump(file, { database, credentials, schemaOnly, keepOwner, mode })`: Writes a database's schema and data, or its schema alone, to a file, as the user in `credentials`, which defaults to your `config`. See `cli.js --dump-data` for how. Set `keepOwner` to `true` to do what `--keep-owner` does. `mode` is the file's permissions, such as `0o600` for a backup that no other user of the machine can read.
- `setup.migrate({ database, credentials, log })` and `setup.migrationStatus({ database, credentials })`: Do what `db.migrate()` and `db.migrationStatus()` do, as the user in `credentials`, which defaults to your `config`. See [migrations](#migrations). Nothing is logged unless you supply a `log` function, which is called with each line.
- `setup.connectedAs()`: The user, host, and port the admin connection connected with, for saying so, or `null` for PGlite and SQLite.
- `setup.config` and `setup.engine`: The config that was loaded, and the name of the database it uses by default.
- `setup.close()`: Closes the admin connection.

PGlite and SQLite databases are files, with no users, so the user steps do nothing for them, and the database steps create and delete the file. Dropping one refuses to delete a folder that has something else in it. PGlite databases cannot be dumped.

## Migrations

Once a database has data in it that you want to keep, you cannot create it again each time its schema changes. Instead, write each change as a migration, which is a script that runs once on every copy of your database, such as the one on your computer and the one in production.

To opt in, name the folder in the engine's section of your config, with `checkMigrations` if your app should refuse to start against a database that has not had them:

```javascript
{
  default: 'postgres',
  postgres: {
    config: { host: 'localhost', user: 'app', password: 'secret', database: 'app' },
    migrations: 'db/migrations',
    checkMigrations: true
  }
}
```

Each migration is a file in that folder whose name starts with a number, since they run in the order of their numbers. For example, `db/migrations/1-add-nicknames.js`:

```javascript
module.exports = {
  description: 'gives each user a nickname', // optional, and only used in logs
  async up ({ query, log }) {
    await query('alter table users add column nickname varchar(64)')
    const { rows } = await query('select id, name from users')
    for (const { id, name } of rows) await query('update users set nickname = ? where id = ?', [name.split(' ')[0], id])
    log(`${rows.length} users have a nickname now`)
  }
}
```

`query()` works like `db.query()`, and `log()` logs a line. The file can be an ES module too.

To run the ones that your database has not had yet, either run `cli.js --migrate` or call `db.migrate()`, such as when your app starts. The first one that fails stops the rest and throws.

With `checkMigrations` on, `multiDb.connect()` refuses to make the shared connection until the database has had them: it throws, naming the missing migrations, and closes the connection again, so your app does not serve from a database behind its code. `db.checkMigrations()` runs the same check on a connection of your own. Both warn about the migrations that have changed or that are unknown.

`db.migrationStatus()` resolves to an object with these lists. Everything in them has an `id`, which is its file name without the extension, and an `appliedAt`, which is the date it ran, or `null`:

- `migrations`: Every migration in the folder.
- `pending`: The ones that the database has not had yet.
- `changed`: The ones whose file has changed since they ran.
- `unknown`: The ones that the database has had, but that are not in the folder, such as when a newer version of your app has used the same database.

Some things to know:

- A migration runs once on each database, so once one has run anywhere that matters, write another rather than changing it.
- Each one runs in a transaction, so one that fails changes nothing. MariaDB and MySQL save each change to a schema right away though, even in a transaction, so put only one such change in each migration there.
- A few statements cannot be in a transaction, such as `create index concurrently` in PostgreSQL, or do nothing in one, such as `pragma foreign_keys = off` in SQLite. Set `transaction: false` next to `up` for a migration that needs one of these. If it fails partway, what it did before that stays, and it runs again from the start next time.
- There is no way to undo a migration, so make a backup first with `cli.js --dump-data backup.sql`. To go back to it, run `cli.js --file backup.sql --replace`.
- When several copies of your app start at once, only one of them runs each migration, and the others wait for it.
- `cli.js --create` runs your config's `schema` before the migrations, so leave that file as it was before the first one. You can also have no `schema`, and create your tables in the first migration.
- The migrations that a database has had are recorded in a table named `schema_migrations`, which is created for you. A dump of your data includes it, so a database that you load the dump into only runs the newer ones.

## Writing schemas in a portable way

Here is an example schema that is fully portable across all supported databases:

```sql
create table if not exists parent_t (
  id integer primary key,
  name varchar(64) not null unique,
  note text,
  amount double precision,
  big bigint,
  started date,
  created timestamp default current_timestamp,
  qty integer default 0 check (qty >= 0)
);

create table if not exists child_t (
  id integer primary key,
  parent_id integer,
  foreign key (parent_id) references parent_t(id)
);

create index idx_child_parent on child_t (parent_id);
```

Schema SQL that is portable is roughly:

- `create table if not exists`
- lowercase, unquoted, non-reserved identifiers
- `integer`, `bigint`, `varchar(n)`, `text`, `double precision`, `date`, `timestamp`
- `primary key` on an application-supplied value
- `not null`, `unique`, `default`, and `check` constraints
- `foreign key (...) references ...` written as a table-level constraint
- `default current_timestamp`
- plain `create index` with no `where` clause

That is enough to express most of a typical schema, but just like in the above examples with writing universal queries, sometimes you will not be able to write a universal schema using fully portable syntax and you will need to rely on specific database features. Features that are specific to databases include auto-increment, `text` columns larger than 64KB on MySQL and MariaDB, JSON, case sensitivity, etc. As such, **you are much more likely to need database-specific schemas than you are to need database-specific queries**.

### Making portable schemas when you need database-specific features

Either:

**Hand-write per-database schema files.** Multi-DB Driver configures `schema` per database, so the parts that cannot be expressed portably can differ per engine while the rest of your application stays the same. This is the simplest answer for the auto-increment problem.

**Or generate them automatically by writing your schema in a neutral format.** If you want a single source of truth, define the schema in a neutral form and emit the dialect-specific schema from it.

Here is an example in [Knex](https://knexjs.org/guide/schema-builder.html):

```javascript
const fs = require('fs')

const define = k => k.schema.createTable('widgets', t => {
  t.increments('id')
  t.string('name', 64).notNullable().unique()
  t.text('note')
  t.integer('qty').defaultTo(0)
  t.timestamp('created').defaultTo(k.fn.now())
})

for (const [client, file] of [['pg', 'postgres.sql'], ['mysql2', 'mysql.sql'], ['better-sqlite3', 'sqlite.sql']]) {
  const k = require('knex')({ client, useNullAsDefault: true })
  fs.writeFileSync(file, define(k).toString() + ';\n') // knex leaves off the final semicolon
  k.destroy()
}
```

That writes three schema files, which between them cover all five databases: use `postgres.sql` for PostgreSQL and PGlite, and `mysql.sql` for both MySQL and MariaDB.

`postgres.sql`:

```sql
create table "widgets" ("id" serial primary key, "name" varchar(64) not null, "note" text, "qty" integer default '0', "created" timestamptz default CURRENT_TIMESTAMP);
alter table "widgets" add constraint "widgets_name_unique" unique ("name");
```

`mysql.sql`:

```sql
create table `widgets` (`id` int unsigned not null auto_increment primary key, `name` varchar(64) not null, `note` text, `qty` int default '0', `created` timestamp default CURRENT_TIMESTAMP);
alter table `widgets` add unique `widgets_name_unique`(`name`);
```

`sqlite.sql`:

```sql
create table `widgets` (`id` integer not null primary key autoincrement, `name` varchar(64) not null, `note` text, `qty` integer default '0', `created` datetime default CURRENT_TIMESTAMP);
create unique index `widgets_name_unique` on `widgets` (`name`);
```

Other tools in the same family include [Prisma](https://www.prisma.io/docs/orm/prisma-schema), [Atlas](https://atlasgo.io/), [Liquibase](https://www.liquibase.com/), and the schema builders in [Sequelize](https://sequelize.org/) and [TypeORM](https://typeorm.io/). You do not have to adopt the whole tool: Knex above is only being used to generate SQL, which you can then hand to Multi-DB Driver as a per-database `schema` file.
