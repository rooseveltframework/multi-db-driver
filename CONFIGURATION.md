## Creating a Multi-DB Driver config

The following params are available when creating your Multi-DB Driver config file or passing params via the constructor:

### Required params

- `default` *[String]*: Which database your app will use by default.
  - Available options:
    - `mariadb`
    - `mysql`
    - `postgres`
    - `pglite`
    - `sqlite`

- `[mariadb|mysql|postgres|pglite|sqlite]` *[Object]*: Configs specific to each database.
  - `config` *[Object]*: Which config to attempt to connect to your database with by default. This object will be passed directly to the database driver, so the values should be set to whatever the database driver expects you to use to connect (e.g. `host`, `port`, `user`, `password`, `database`, other database configuration options).
    - For PGlite, `database` is the path to a folder, and for SQLite, it is the path to a file. Any other values are passed to the driver as its options.
    - It is recommended that you set the user to a less privileged user, typically meaning this user should be able to insert and delete data, but not create, alter, or drop tables.
    - If the credentials you specify do not exist, they can be created from the CLI scripts, which will use the `adminConfig` to connect in order to create the less privileged credentials.
  - `adminConfig` *[Object]*:  Same as `config` but you should configure it to use more privileged credentials, e.g. an account that is authorized to create tables, drop tables, administrate other users, etc. This config will be used for the CLI scripts for setup and teardown tasks. The regular, typically less-privileged config will be used for your app's business logic. PGlite and SQLite have no users, so they do not need one.
  - `schema` *[String]*: Relative path to a file with what set of SQL statements you want to execute against your database when it is freshly created by the CLI scripts, if any. Default: `undefined`.
  - `migrations` *[String]*: Relative path to a folder with your database's [migrations](./USAGE.md#migrations), which change its schema or its data after it is created, if any. Default: `undefined`.
  - `checkMigrations` *[Boolean]*: Whether `multiDb.connect()` refuses the shared connection when the default database has not had the migrations in the `migrations` folder, with an error that names them, so that an app does not serve from a database behind its code. The migrations that have changed or that are unknown are warned about. `db.checkMigrations()` runs the same check on a connection of your own. Default: `false`.

### Optional params

- `admin` *[Boolean]*: Force the use of `adminConfig` for your database instead of the regular `config`. Default: `false`.

- `guessCredentials` *[Boolean or String]*: Whether to try a series of common default credentials when the configured credentials cannot connect, then whichever of `config` or `adminConfig` was not tried first. For PostgreSQL, the first it tries are its unix sockets in `/var/run/postgresql` and `/tmp`, at the port of your server, as the user running the app and as `postgres`, which need no password, and are how an admin connects on most Linux installs, and on Postgres.app and Homebrew. Default: `'development'` for apps, `true` for the CLI scripts and `multiDb.setup()`.
  - Available options:
    - `true`: Always guess.
    - `'development'`: Guess only when the `NODE_ENV` environment variable is set to `development`. An unset `NODE_ENV` counts as not development, so a deployment that forgets to set it does not guess.
    - `false`: Never guess.
  - Guessing is limited to development for apps by default because a deployed app whose own credentials fail would otherwise quietly connect as a superuser, possibly to a different database entirely.
  - Any other value is reported as an error and treated as `false`.
  - A warning is logged whenever a guessed set of credentials is the one that connects.

- `loggerConfig` *[Object]*: Options to suppress various kinds of logging.

Default:

```json
loggerConfig: {
  log: true, // regular logs
  warn: true, // warnings
  error: true, // logging errors
  verbose: false // verbose logging
}
```

- `questionMarkParamsForPostgres` *[Boolean]*: Automatically convert parameterized query placeholders from `?` to `$ + number` within Multi-DB Driver for PostgreSQL and PGlite queries so you can use the `?` syntax in them, which isn't possible in native PostgreSQL queries. Default: `true`.
  - Only the placeholders are changed; the rest of the query is left exactly as written. A `?` inside a string, a quoted identifier, a comment, or a dollar-quoted body is left alone, as are the jsonb `?|`, `?&`, and `@?` operators. In `?||` and `?&&`, the `?` is a placeholder.
  - A query that already uses `$1` style placeholders is left untouched, so you can write native PostgreSQL queries without turning this off.
  - The jsonb `?` operator on its own cannot be told apart from a placeholder, so a query that uses it needs `disableQuestionMarkParamsForPostgres` set in its query object.

- `throwOnError` *[Boolean]*: Throw when a query fails, which is what every database driver underneath does, and what code written against one expects. A failed query is not logged then, since the code that catches it decides what to do with it. A query against a database whose driver is not installed or that never connected, and a query argument that is not a query, throw too. Set it to `false` to have a failed query logged and resolve to `{ error }` instead, which code then has to check for, or it continues as though the query had worked, such as telling someone that what failed to save was saved. Default: `true`. It has no effect on the CLI scripts or `multiDb.setup()`, which always stop at the first failure.

- `mergeConfig` *[Boolean]*: Merge config values passed via constructor or environment variable with any `.multi-db-config.json` or `.multi-db-driver-config.json` file detected in your app's directory structure. A param you supply replaces the whole param of the same name in the file, so supplying a `postgres` object replaces all of the file's `postgres` object. Default: `true`.

### Example configs

Example for MariaDB:

````json
{
  "default": "mariadb",
  "mariadb": {
    "config": {
      "host": "localhost",
      "port": 3306,
      "user": "app_name",
      "password": "app_password",
      "database": "app_name"
    },
    "adminConfig": {
      "host": "localhost",
      "port": 3306,
      "user": "root",
      "password": "password",
      "database": "mysql"
    },
    "schema": "db/schema.sql"
  }
}
````

Example for MySQL:

````json
{
  "default": "mysql",
  "mysql": {
    "config": {
      "host": "localhost",
      "port": 3306,
      "user": "app_name",
      "password": "app_password",
      "database": "app_name"
    },
    "adminConfig": {
      "host": "localhost",
      "port": 3306,
      "user": "root",
      "password": "password",
      "database": "mysql"
    },
    "schema": "db/schema.sql"
  }
}
````

If a login fails with an error about the server's RSA public key, which MySQL 8 and newer need when you connect without TLS, either connect with TLS by setting `ssl`, or set `"allowPublicKeyRetrieval": true` if you trust the network between your app and the server. Both are [mysql2](https://www.npmjs.com/package/mysql2) options that go in `config` and `adminConfig`.

Example for PostgreSQL:

```json
{
  "default": "postgres",
  "postgres": {
    "config": {
      "host": "localhost",
      "port": 5432,
      "user": "app_name",
      "password": "app_password",
      "database": "app_name"
    },
    "adminConfig": {
      "host": "localhost",
      "port": 5432,
      "user": "admin",
      "password": "admin_password",
      "database": "postgres"
    },
    "schema": "db/schema.sql"
  }
}
```

Example for PGlite:

```json
{
  "default": "pglite",
  "pglite": {
    "config": {
      "database": "pg-data"
    },
    "schema": "db/schema.sql"
  }
}
```

Example for SQLite:

````json
{
  "default": "sqlite",
  "sqlite": {
    "config": {
      "database": "db.sqlite"
    },
    "schema": "db/schema.sql"
  }
}

````

You could also create a single config that has configs for multiple databases or all of them if you like, but only one can be connected to per instance of Multi-DB Driver.

## Multi-DB Driver API

When you connect to a database using Multi-DB Driver like in the below example, the constructor will return a `db` object.

```javascript
const db = await require('multi-db-driver')(config)
```

To use one connection in every file of your app without passing `db` around, see [sharing one connection across your app](./USAGE.md#sharing-one-connection-across-your-app).

This is the structure of the `db` object that Multi-DB Driver returns:

- `db.query(...)` *[Function]*: Universal database query method that works on all supported databases.
  - Arguments you can pass:
    - `query` *[String or Object]*:
      - When supplied a string as an argument, it will execute the query string against the default driver.
      - When supplied an object as an argument, you can supply the following keys:
        - `default`: A query string to execute against whichever database is the default.
        - `mariadb`: A query string that will only execute against MariaDB databases.
        - `mysql`: A query string that will only execute against MySQL databases.
        - `postgres`: A query string that will only execute against PostgreSQL databases.
        - `pglite`: A query string that will only execute against PGlite databases.
        - `sqlite`: A query string that will only execute against SQLite databases.
        - `disableQuestionMarkParamsForPostgres`: Set to true to prevent the query from attempting to normalize parameterized query placeholders from `?` syntax to `$1 $2 $3 etc` syntax for PostgreSQL and PGlite queries.
    - `params` *[Array]*: Optional array of parameters to supply values to the query.
      - When supplied an array of values, it will perform a normal query.
      - When supplied an array of objects or an array of arrays, it will perform a transaction that runs the query once for each of them. See [running a query once for each row](./USAGE.md#running-a-query-once-for-each-row).
    - `next(db, result)` *[Function]*: Optional callback function to execute when the query is finished.
      - Arguments provided:
        - `db` *[String]*: Which database the query was executed against.
        - `result` *[Object]*: The resulting object from the query the database driver gives you.

- `db.transaction(work)` *[Function]*: Runs several queries as one transaction. See [transactions](./USAGE.md#transactions).

- `db.migrate({ log })` *[Function]*: Runs each of your [migrations](./USAGE.md#migrations) that the database has not had yet, and resolves to a list of the ones it ran. To handle what it logs yourself, supply a `log` function, which is called with each line.

- `db.migrationStatus()` *[Function]*: Says which of your migrations the database has had. See [migrations](./USAGE.md#migrations) for what it resolves to.

- `db.checkMigrations()` *[Function]*: Throws when the database has not had the migrations in the `migrations` folder, naming the missing ones, and warns about the ones that have changed or that are unknown. `multiDb.connect()` runs it when the config's `checkMigrations` is on. See [migrations](./USAGE.md#migrations).

- `db.testConnection()` *[Function]*: Runs `select 1` against the default database and logs whether it worked. Returns the result, or `undefined` if it failed.

- `db.endConnection()` *[Function]*: Closes the connection, such as when your app exits.

- `db.config` *[Object]*: Object representing the config loaded.

- `db.driver` *[Object]*: The object the default database driver module returns in case you need to interact with it directly.

- `db.drivers` *[Object]*: Object collection of all the driver modules currently loaded.

- `db.mariadb` *[Object]*: MariaDB-specific APIs.
  - `driver` *[Object]*: The object the `mariadb` module returns in case you need to interact with it directly.
  - `pool` *[Object]*: The pool instance returned by [mariadb](https://github.com/mariadb-corporation/mariadb-connector-nodejs)'s createPool method once instantiated.
  - `conn` *[Object]*: Another name for `pool`.
  - `username` *[String]*: Username of the current active connection, if a connection is active.
  - `database` *[String]*: Which database the currently active connection is connected to, if a connection is active.
  - `query(query, params)` *[Function]*: Function that takes the same `query` and `params` as `db.query()` and executes them against the `mariadb` driver.

- `db.mysql` *[Object]*: MySQL-specific APIs.
  - `driver` *[Object]*: The object the `mysql2` module returns in case you need to interact with it directly.
  - `pool` *[Object]*: The pool instance returned by [mysql2's createPool](https://github.com/sidorares/node-mysql2#using-connection-pools) method once instantiated.
  - `conn` *[Object]*: Another name for `pool`.
  - `username` *[String]*: Username of the current active connection, if a connection is active.
  - `database` *[String]*: Which database the currently active connection is connected to, if a connection is active.
  - `query(query, params)` *[Function]*: Function that takes the same `query` and `params` as `db.query()` and executes them against the `mysql2` driver.

- `db.postgres` *[Object]*: PostgreSQL-specific APIs.
  - `driver` *[Object]*: The object the `pg` module returns in case you need to interact with it directly.
  - `pool` *[Object]*: The instance of [pg.Pool](https://node-postgres.com/apis/pool) created by Multi-DB Driver once instantiated.
  - `client` *[Object]*: Another name for `pool`.
  - `username` *[String]*: Username of the current active connection, if a connection is active.
  - `database` *[String]*: Which database the currently active connection is connected to, if a connection is active.
  - `query(query, params)` *[Function]*: Function that takes the same `query` and `params` as `db.query()` and executes them against the `pg` driver.

- `db.pglite` *[Object]*: PGlite-specific APIs.
  - `driver` *[Object]*: The object the `@electric-sql/pglite` module returns in case you need to interact with it directly.
  - `db` *[Object]*: The database instance returned by [@electric-sql/pglite's Database constructor](https://github.com/electric-sql/pglite?tab=readme-ov-file#main-constructor) once instantiated.
  - `query(query, params)` *[Function]*: Function that takes the same `query` and `params` as `db.query()` and executes them against the `@electric-sql/pglite` driver.

- `db.sqlite` *[Object]*: SQLite-specific APIs.
  - `driver` *[Object]*: The object the `better-sqlite3` module returns in case you need to interact with it directly.
  - `db` *[Object]*: The database instance returned by [better-sqlite3's Database constructor](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/api.md#new-databasepath-options) once instantiated.
  - `query(query, params)` *[Function]*: Function that takes the same `query` and `params` as `db.query()` and executes them against the `better-sqlite3` driver.
