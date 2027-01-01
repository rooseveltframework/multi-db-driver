## 2.2.1

- Added `checkMigrations`, which makes `multiDb.connect()` refuse the shared connection when the default database has not had the migrations in the `migrations` folder, with an error that names them, so that an app does not serve from a database behind its code. The migrations that have changed or that are unknown are warned about. `db.checkMigrations()` runs the same check on a connection of your own. See [migrations](https://rooseveltframework.org/docs/multi-db-driver/latest/usage/#migrations).
- Updated dependencies.

## 2.2.0

- Added migrations: numbered scripts that each change a database once. Set the new `migrations` param to the folder they are in, then run the ones a database has not had yet with `db.migrate()`, `setup.migrate()`, or `cli.js --migrate`, and check which it has had with `db.migrationStatus()`, `setup.migrationStatus()`, or `cli.js --migration-status`. `cli.js --create` runs them too. See [migrations](https://rooseveltframework.org/docs/multi-db-driver/latest/usage/#migrations).
- Added a `replace` option to `setup.load()`, and `--replace` to `cli.js --file`, which empty the database first, such as to restore a backup.
- Added a `mode` option to `setup.dump()`, which sets the file's permissions, such as to keep a backup from the machine's other users.
- Changed PostgreSQL dumps to leave out who owns each table and who else can use it, so that any user can load them. To keep those, set the new `keepOwner` option of `setup.dump()` to `true`, or use `--keep-owner`.
- Changed loading a PostgreSQL file with `psql` to run it in one transaction, so that a file that fails leaves nothing behind, which is how it already worked without `psql`. To load a file with a statement that cannot be in a transaction, such as `create index concurrently`, set the new `transaction` option of `setup.load()` to `false`, or use `--no-transaction`.

## 2.1.2

- Added `multiDb.connect(config)`, which makes one connection for your whole app to share. Any file can then call `query()`, `transaction()`, and `endConnection()` on the module itself. See [sharing one connection across your app](https://rooseveltframework.org/docs/multi-db-driver/latest/usage/#sharing-one-connection-across-your-app).
- Added "did you mean" suggestions for typos in configs, query objects, and CLI options.
- Added `setup.config`, the config that `multiDb.setup()` loaded.
- Fixed `setup.dropDatabase()`, `cli.js --create`, and `cli.js --destroy` deleting a folder that is not a database when `database` names one.
- Fixed PostgreSQL dumps corrupting text that is not UTF-8 or that has a Unicode line separator in it.
- Fixed dumping a SQLite database that is not there replacing the previous dump with an empty one.
- Fixed `setup.load()` ignoring its `database` option for PGlite and SQLite, and for PostgreSQL when `psql` is not installed.
- Fixed `setup.load()` and `cli.js --file` hanging when a file's statements return a lot of data, and failing with version 9.4 and newer of MySQL's command line client.
- Fixed MySQL dumps and loads ignoring the configured port when the host is `localhost`.
- Fixed MySQL dumps failing to load back into a server that has GTIDs on, which newer versions do by default.
- Fixed dumping a MariaDB database with the `mysqldump` from MySQL 8.0.
- Fixed `multiDb.setup()` and the CLI scripts ignoring `guessCredentials` in a config file, and connecting as the app's user when `MULTI_DB_DRIVER_CONFIG_LOCATION` names a file with `mergeConfig: false`.
- Fixed the CLI scripts exiting without an error when the command is missing or misspelled, or when a prompt is not answered.
- Fixed `setup.connectedAs()` failing with a type error when no admin could connect.
- Fixed a broken PGlite database, or a PostgreSQL connection that drops during a transaction, crashing the process.
- Fixed a PostgreSQL login that fails for lack of a password keeping the process from exiting.
- Fixed a failed MariaDB login taking 10 seconds and not saying why.
- Fixed queries with an array of rows, and malformed queries with `throwOnError` off, resolving to `undefined`.
- Fixed `tx.query()` not accepting a query object or an array of rows.
- Fixed placeholders before `||` and `&&`, and the `@?` operator, breaking PostgreSQL and PGlite queries.
- Fixed SQLite configs ignoring driver options such as `readonly`, and using a temporary database when `database` is missing.
- Fixed SQLite `:memory:` databases failing to open on Windows.
- Fixed errors that did not say why a config file, a driver, or a SQLite database could not be loaded, or why guessed credentials were needed.
- Fixed `guessCredentials` trying a database that MariaDB servers do not have.
- Fixed the module failing to load when the user running it has no name, which is common in containers.
- Updated dependencies.

## 2.1.1

- Fixed a bug that caused an app whose entry script is named `cli.js` to be treated as Multi-DB Driver's own CLI, which made SQLite and PGlite queries ignore their params and return no rows, made failed queries resolve to `{ error }` rather than throw, and turned on `guessCredentials` outside development.
- Fixed SQLite queries such as `WITH ... SELECT`, `PRAGMA`, `EXPLAIN`, and `INSERT ... RETURNING` returning what they changed rather than their rows. Whether a statement returns rows is now asked of SQLite rather than guessed from whether it starts with `select`.
- Fixed `cli.js --create` and `setup.createDatabase()` creating nothing for PGlite, while reporting success, unless the config had a `schema`. `setup.load()` into a PGlite or SQLite database that is not there now says to create it first.
- Fixed `setup.dump()` and `cli.js --dump-schema` and `--dump-data` crashing the process when dumping a SQLite database into a folder that is not there, and resolving before the file was written in full. Every engine now refuses a folder that is not there with a clear error.
- Fixed a dump that fails overwriting the previous one. Every engine now writes its dump in full before putting it in place.
- Fixed `loggerConfig.verbose: true` and the CLI's `--enable-verbose` flag doing nothing.
- Changed a config whose `default` is not a supported engine, or that has no section for it, to throw a clear error rather than a type error from deep inside the module.
- Updated dependencies.

## 2.1.0

- Added `multiDb.setup(params)`, which does what the CLI scripts do, from a script of your own: creating and dropping the user and the database, loading SQL into it, and dumping it out. Each step is safe to run again. See [setting up a database from a script](https://rooseveltframework.org/docs/multi-db-driver/latest/usage/#setting-up-a-database-from-a-script).
- Changed `guessCredentials` to guess at the port of the app's server, rather than at each database's default port, where another server could be.
- Changed `guessCredentials` to try PostgreSQL's unix sockets first, in `/var/run/postgresql` and `/tmp`, as the user running the script and as `postgres`, at the port of the app's server. This is how the admin connection works on most Linux installs, and on Postgres.app and Homebrew, with no password.
- Updated dependencies.

## 2.0.0

- Breaking: Changed error behavior so that a query that fails now throws, rather than logging the error and resolving to `{ error }`, which is what every database driver underneath does, and what code written against one expects. Code that did not check for `{ error }` carried on as though a failed query had worked. A query against a database whose driver is not installed or that never connected, and a query argument that is not a query, throw too. The new `throwOnError` param controls this: set it to `false` to restore the old behavior. The CLI scripts keep the old behavior.
- Added `db.transaction(work)`, which runs several queries, including different statements, as one transaction on one connection, committing them once `work` resolves and rolling them back if it throws. Transactions made by passing an array of rows to `db.query()` run one statement once for each row, and still work as before.
- Updated dependencies.

## 1.3.0

- Breaking: Apps no longer fall back to guessed credentials when their configured credentials fail, unless the `NODE_ENV` environment variable is set to `development`. The new `guessCredentials` param controls this: set it to `true` to always guess, which restores the old behavior, `'development'` to guess only in development, which is the default for apps, or `false` to never guess, including from the CLI. A warning is now logged whenever a guessed set of credentials is the one that connects.
- Changed MariaDB, MySQL, and PostgreSQL queries to go through the connection pool rather than through one connection checked out of it at startup. This change should improve performance and stability.
- Fixed a bug that caused a single insert or update to be run as a transaction when its first param was `null`, a date, a buffer, or any other object, which ran the query once per param and threw on `null`. Params are now treated as transaction rows only when every one of them is an array or a plain object.
- Fixed a bug that caused a failed connection attempt to leave its pool open, which could keep the process from exiting.
- Fixed a bug that caused an idle PostgreSQL connection that dropped to crash the process, since the error it emits had no listener.
- Fixed the reason each connection attempt failed being thrown away. When no credentials connect, each attempt and its error are now logged.
- Fixed `loggerConfig.warn` being ignored, which prevented the CLI's `--suppress-logs` flag from suppressing warnings.
- Fixed database drivers being loaded from Multi-DB Driver's own dependencies rather than the app's whenever it has copies of its own, such as when it is linked to a clone or installed by a package manager that keeps each package's dependencies apart, such as pnpm. Drivers are now loaded from the app, found from the working directory the same way the config file is, with Multi-DB Driver's own copy as the fallback.
- Updated dependencies.

## 1.2.2

- Fixed a bug that caused the message logged on a successful database connection to print `[Function: bold]` instead of naming the user and database that were connected to.
- Fixed a bug that left `db.driver` and each `db.[database].driver` undefined instead of exposing the loaded driver module as documented.
- Simplified much of the code and removed some dependencies.

## 1.2.1

- Fixed a bug that prevented Multi-DB Driver from being loaded at all in contexts where `process.argv[1]` is undefined, such as the Node REPL or `node -e`.
- Reduced the size of the published npm package by excluding the test suite and development tooling from it.

## 1.2.0

- Fixed a bug that caused the `--create` CLI command to create MySQL and MariaDB users that could only connect from the database server's own host, which prevented the created user from logging in from anywhere else.
- Fixed a bug that caused the `--dump-schema` and `--dump-data` CLI commands to ignore the configured host and port, always attempting to dump from the default port on localhost.
- Fixed a bug that caused `testConnection` to report a successful connection when the connection test query had failed.
- Fixed a bug that prevented `~` from working in file paths. Paths beginning with `~` are now expanded to the current user's home directory in SQLite and PGlite database paths, schema paths, the `--file`, `--dump-schema`, and `--dump-data` CLI arguments, and the `MULTI_DB_DRIVER_CONFIG_LOCATION` environment variable.
- Improved the error reported when a configured database's driver is not installed: Multi-DB Driver now names the missing package and the command to install it, instead of reporting that the database is configured improperly. Queries against such a database report the same thing, rather than failing with an error about an undefined property.
- Updated dependencies.

## 1.1.3

- Fixed a bug that prevented errors from surfacing at times.
- Updated dependencies.

## 1.1.2

- Fixed a bug that prevented the most recent versions of MariaDB from working.
- Updated dependencies.

## 1.1.1

- Altered `configFinder.js` to look for both `.multi-db-config.json` and `.multi-db-driver-config.json` when searching for user defined config file.
- Updated dependencies.

## 1.1.0

- Changed all instances of `multi-db`, `MULTI_DB`, etc to `multi-db-driver`, `MULTI_DB_DRIVER`, etc for clarity.
- Updated various dependencies.

## 1.0.2

- Altered the logic of the `query` method to perform a transaction if `params` is supplied an array of objects or an array of arrays.
- Fixed a CLI text alignment issue.
- Updated dependencies.

## 1.0.1

- Fixed README typo regarding the npm package name.

## 1.0.0

- Initial commit.
