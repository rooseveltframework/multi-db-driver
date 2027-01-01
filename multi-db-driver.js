const fs = require('fs')
const os = require('os')
const checkForTypos = require('./lib/checkForTypos')
const configFinder = require('./lib/configFinder')
const createLogger = require('./lib/createLogger')
const loadDriver = require('./lib/loadDriver')
const migrations = require('./lib/migrations')
const queryParser = require('./lib/queryParser')
const resolvePath = require('./lib/resolvePath')

// connects to each database in the config and returns a db object with one api for all of them
async function multiDb (params) {
  const config = configFinder(params, Object.keys(multiDb.drivers))
  const logger = createLogger(config.loggerConfig)
  const throwOnError = config.throwOnError ?? true
  const defaultDb = config.default
  const db = { config, drivers: multiDb.drivers }
  const connections = {} // the pool or database of each engine that is connected
  const failures = {} // the reason each other engine is not connected

  // whether to try common credentials when the configured ones cannot connect. an unset NODE_ENV does not count as development
  const guessCredentials = config.guessCredentials === true || ((config.guessCredentials ?? 'development') === 'development' && process.env.NODE_ENV === 'development')

  // for each engine: its name in logs, the db object properties that hold its connection, how to open that connection, and how to run a query on it
  const engines = {
    mariadb: {
      emoji: '🦭',
      label: 'MariaDB',
      exposeAs: ['pool', 'conn'],
      async open (credentials, isGuess) {
        // a pool that cannot connect retries for 10 seconds and does not say why, so try one connection first. only the app's own server is worth waiting for, since it may still be starting
        const { createConnection, createPool } = multiDb.drivers.mariadb
        let reason
        try {
          const connection = await createConnection(credentials)
          await connection.end()
        } catch (e) {
          reason = e
        }
        const isRefused = ['28000', '42000'].includes(reason?.sqlState) // the user, password, or database is wrong
        if (reason && (isRefused || isGuess)) throw reason
        return openPool(createPool(credentials)).catch(e => { throw reason || e })
      },
      run: async (connection, sql, params) => ({ rows: await connection.query(sql, params) })
    },
    mysql: {
      emoji: '🐬',
      label: 'MySQL',
      exposeAs: ['pool', 'conn'],
      open: credentials => openPool(multiDb.drivers.mysql.createPool(credentials)),
      async run (connection, sql, params) {
        const full = await connection.query(sql, params) // the rows, then a description of their columns
        return { full, rows: full[0] }
      }
    },
    pglite: {
      emoji: '⚡️',
      label: 'PGlite',
      exposeAs: ['db'],
      usesDollarParams: true,
      async open ({ database, ...options }) {
        const folder = resolvePath(database)
        if (!fs.existsSync(folder)) throw new Error('there is no database there')
        const pglite = new multiDb.drivers.pglite.PGlite(folder, options)
        await pglite.waitReady
        return pglite
      },
      run: (connection, sql, params) => connection.query(sql, params)
    },
    postgres: {
      emoji: '🐘',
      label: 'PostgreSQL',
      exposeAs: ['pool', 'client'],
      usesDollarParams: true,
      async open (credentials) {
        const { Client, Pool } = multiDb.drivers.postgres
        if (!credentials.password) {
          // if the server asks for a password after all, a pool leaves its connection open, which stops the process from exiting. a client can be ended, so try with one first
          const client = new Client(credentials)
          await client.connect().finally(() => client.end())
        }
        const pool = new Pool(credentials)
        pool.on('error', e => logger.error('🐘', 'PostgreSQL error...', e)) // an idle connection that drops emits an error, which would crash the process if nothing were listening
        return openPool(pool)
      },
      run: (connection, sql, params) => connection.query(sql, params)
    },
    sqlite: {
      emoji: '🪶',
      label: 'SQLite',
      exposeAs: ['db'],
      async open ({ database, ...options }) {
        const Database = multiDb.drivers.sqlite
        return new Database(resolvePath(database), { fileMustExist: true, ...options })
      },
      async run (connection, sql, params) {
        const statement = connection.prepare(sql)
        const runWith = params => statement.reader ? statement.all(params) : statement.run(params)
        if (!areRows(sql, params)) return { rows: runWith(params || []) }

        // each row is bound as is, since sqlite can bind params such as @name by name. this transaction is synchronous, so no other query can become part of it
        const results = connection.transaction(() => params.map(runWith))()
        return { rows: statement.reader ? results.flat() : [] }
      }
    }
  }

  // whether params are rows, each an array or a plain object, to run a query once for each of in a transaction
  function areRows (sql, params) {
    return Array.isArray(params) && params.length > 0 && !/^\s*select/i.test(sql) && params.every(param => Array.isArray(param) || (param != null && Object.getPrototypeOf(param) === Object.prototype))
  }

  // takes a connection out of a pool, which has to be released afterward
  const checkOut = pool => pool.getConnection ? pool.getConnection() : pool.connect()

  // checks that a pool can connect, and closes it if it cannot
  async function openPool (pool) {
    try {
      const connection = await checkOut(pool)
      await connection.release()
      return pool
    } catch (e) {
      await pool.end().catch(() => {})
      throw e
    }
  }

  // gets an engine's sql out of a query, which is either a string or an object with a string for each engine
  function toSql (name, query, skipRewrite) {
    if (typeof query === 'object') checkForTypos(logger, 'query param', query, ['default', ...Object.keys(engines), 'disableQuestionMarkParamsForPostgres'])
    const sql = [query, query?.[name], query?.default].find(candidate => typeof candidate === 'string')
    if (sql === undefined) throw new Error(`db.query called with neither a string nor an object with a ${name} or default query.`)
    const rewrite = engines[name].usesDollarParams && config.questionMarkParamsForPostgres !== false && !skipRewrite && !query.disableQuestionMarkParamsForPostgres
    return rewrite ? queryParser(sql) : sql
  }

  // runs sql on a connection, once for each row if its params are rows
  async function runOn (connection, name, sql, params) {
    const { run } = engines[name]
    if (name === 'sqlite' || !areRows(sql, params)) return run(connection, sql, params)
    const results = []
    for (const row of params) results.push((await run(connection, sql, Array.isArray(row) ? row : Object.values(row))).rows)
    return { rows: results.filter(Array.isArray).flat() }
  }

  // calls work with one connection, which nothing else uses until it is done. pglite and sqlite only have the one, so other queries can use it too
  async function reserve (name, work) {
    if (name === 'pglite' || name === 'sqlite') return work(connections[name])
    const connection = await checkOut(connections[name])
    const ignore = () => {}
    connection.on?.('error', ignore) // a connection that drops between queries emits an error, which would crash the process if nothing were listening. the next query on it throws
    try {
      return await work(connection)
    } finally {
      connection.off?.('error', ignore)
      await connection.release?.()
    }
  }

  // calls work with a connection in a transaction, which is committed once work resolves or rolled back if it throws
  async function transact (name, connection, work, begin = 'BEGIN') {
    if (name === 'pglite') return connection.transaction(work)
    const { run } = engines[name]
    await run(connection, begin)
    try {
      const result = await work(connection)
      await run(connection, 'COMMIT')
      return result
    } catch (e) {
      await run(connection, 'ROLLBACK').catch(() => {}) // the first error is the one worth reporting
      throw e
    }
  }

  // does work that queries an engine. if it fails, its error is thrown, or is logged and returned when throwOnError is off
  async function attempt (name, kind, work, details) {
    const { emoji, label } = engines[name]
    try {
      if (failures[name]) throw new Error(`Cannot query ${label}: ${failures[name]}`)
      return await work()
    } catch (error) {
      if (throwOnError) throw error
      logger.error(emoji, `${label} ${kind} error...`)
      if (details) {
        logger.error('Query attempted: ', details.query)
        logger.error('Params supplied: ', details.params)
      }
      logger.error(error)
      return { error }
    }
  }

  for (const [name, { emoji, label, exposeAs, open }] of Object.entries(engines)) {
    db[name] = {
      query: (query, params, skipRewrite) => attempt(name, 'query', () => {
        const sql = toSql(name, query, skipRewrite)
        const work = connection => runOn(connection, name, sql, params)
        return name !== 'sqlite' && areRows(sql, params) ? reserve(name, connection => transact(name, connection, work)) : work(connections[name])
      }, { query, params })
    }

    // each driver is loaded even if the config has no section for it, since db.drivers has them all
    const driver = multiDb.drivers[name]
    try {
      multiDb.drivers[name] = db[name].driver = await loadDriver(driver)
    } catch (e) {
      failures[name] = e.message
      logger.verbose(`${name} driver ${driver} could not be loaded.`)
    }

    if (!config[name]) {
      failures[name] = `the config has no ${name} section.`
      continue
    }

    if (!failures[name]) {
      const serverless = name === 'pglite' || name === 'sqlite' // files, which have no users
      const [first, second] = config.admin && !serverless ? ['adminConfig', 'config'] : ['config', 'adminConfig']
      const configured = config[name][first]
      const credentialsToTry = [configured]
      if (guessCredentials && !serverless) {
        const port = config[name].config?.port ?? config[name].adminConfig?.port // where the app's server is, since another one could be at the default port
        credentialsToTry.push(...multiDb.defaultCredentials[name].map(guess => ({ ...guess, port: port ?? guess.port })), config[name][second])
      }

      const attempts = configured ? [] : [`the ${name} section of the config has no ${first}`] // the reason each one failed
      for (const credentials of credentialsToTry.filter(Boolean)) {
        const { user, host, port, database } = credentials
        try {
          if (serverless && !database) throw new Error('the config does not say where it is')
          connections[name] = await open(credentials, credentials !== configured)
        } catch (e) {
          attempts.push(`${serverless ? `database ${database}` : `user ${user} on ${host || 'localhost'}${port ? ':' + port : ''}`}: ${String(e.message || e.code || e).split('\n')[0]}`)
          continue
        }
        for (const property of exposeAs) db[name][property] = connections[name]
        Object.assign(db[name], { username: user, database, credentials })
        if (credentials !== configured) logger.warn('⚠️', `${emoji} ${label} could not connect with the configured credentials, so it connected with guessed credentials instead: user ${user}, database ${database}. Reason: ${attempts[0]}`)
        logger.log(emoji, `${label} database connected${serverless ? '' : ` with user ${user}`} to database ${database}`)
        break
      }
      if (!connections[name]) failures[name] = `it is not connected. Connection attempts: ${attempts.join('; ')}`
    }
    if (failures[name]) logger.error(emoji, `Cannot use ${label}: ${failures[name]}`)
  }

  db.driver = db[defaultDb].driver

  // runs a query on the default database. params and postprocess are both optional
  db.query = async (query, params, postprocess) => {
    if (typeof params === 'function') postprocess ||= params
    const result = await db[defaultDb].query(query, Array.isArray(params) ? params : [])
    return typeof postprocess === 'function' ? postprocess(defaultDb, result) : result
  }

  // makes a function that runs queries on one connection to the default database, such as those in a transaction. one that fails always throws
  const queryOn = connection => async (query, params, skipRewrite) => runOn(connection, defaultDb, toSql(defaultDb, query, skipRewrite), params)

  // runs several queries on the default database as one transaction, by calling work with a tx whose query method runs each of them. a query that fails in it rolls it back
  db.transaction = work => attempt(defaultDb, 'transaction', () => reserve(defaultDb, connection => transact(defaultDb, connection, tx => work({ query: queryOn(tx) }))))

  // says which migrations are in the config's folder of them, and which of those the default database has had
  db.migrationStatus = () => attempt(defaultDb, 'migration', () => migrations.status(queryOn(connections[defaultDb]), config[defaultDb].migrations))

  // runs each migration that the default database has not had yet, and returns them. log is called with each line that says what they are doing
  db.migrate = ({ log = message => logger.log(engines[defaultDb].emoji, message) } = {}) => attempt(defaultDb, 'migration', () => reserve(defaultDb, connection => migrations.run({
    engine: defaultDb,
    folder: config[defaultDb].migrations,
    log,
    query: queryOn(connection),
    transact: work => transact(defaultDb, connection, tx => work(queryOn(tx)), defaultDb === 'sqlite' ? 'BEGIN IMMEDIATE' : undefined) // sqlite waits for another process to finish its own when this starts, rather than failing when it first writes
  })))

  // refuses to let the app run against a database that has not had the migrations it needs, by throwing an error that names them, and warns about the migrations that have changed or that it does not know about. connect runs it when the config's checkMigrations is on, so an app can refuse to start instead of serving from a database behind its code
  db.checkMigrations = () => attempt(defaultDb, 'migration', async () => {
    if (!config[defaultDb].migrations) throw new Error('there is nothing for checkMigrations to check, because the config does not say which folder the migrations are in. Set migrations to the folder of your migrations, or do not ask for the check.')
    const { pending, changed, unknown } = await migrations.status(queryOn(connections[defaultDb]), config[defaultDb].migrations)
    if (pending.length) {
      throw new Error(`The database is missing ${pending.length} migration${pending.length === 1 ? '' : 's'} this version of the app needs: ${pending.map(({ id }) => id).join(', ')}. Back it up if it has data you want to keep, then run the migrations with db.migrate() or cli.js --migrate.`)
    }
    for (const { id } of changed) logger.warn(engines[defaultDb].emoji, `Migration ${id} has changed since it was run on this database.`)
    for (const { id } of unknown) logger.warn(engines[defaultDb].emoji, `This database has had migration ${id}, which this version of the app does not know about, so it may be running an older version of the app than the database expects.`)
  })

  db.testConnection = async () => {
    logger.log('🔌', `Testing ${defaultDb} connection...`)
    const result = await db.query('select 1').catch(error => ({ error }))
    if (result.error) {
      logger.error('Connection failed.', result.error.message)
      return
    }
    logger.log('✅', `Successfully connected to ${db[defaultDb].database}.`)
    return result
  }

  // closes the connection to every engine that has one
  db.endConnection = async () => {
    for (const [name, connection] of Object.entries(connections)) {
      await (connection.end ? connection.end() : connection.close())
      logger.log('🔚', `${engines[name].label} connection ended.`)
    }
  }

  return db
}

// the package each engine's driver is in, which is replaced with the driver itself once it is loaded
multiDb.drivers = {
  mariadb: 'mariadb',
  mysql: 'mysql2/promise',
  pglite: '@electric-sql/pglite',
  postgres: 'pg',
  sqlite: 'better-sqlite3'
  // TODO: add support for more databases?
}

// makes credentials for a server on this machine out of each user, password, and database
const localLogins = (port, logins, options) => logins.map(([user, password, database]) => ({ host: 'localhost', port, user, password, database, ...options }))

let osUser
try {
  osUser = os.userInfo().username
} catch {} // the user has no name in some containers

// common credentials that guessCredentials tries, in order
multiDb.defaultCredentials = {
  mariadb: localLogins(3306, [
    ['mariadb', '', 'mariadb'],
    ['root', 'password', 'mysql'],
    ['admin', 'admin', 'mysql'],
    ['admin', '', 'mysql'],
    ['mariadb', 'mariadb', 'mariadb']
  ], { allowPublicKeyRetrieval: true }),
  mysql: localLogins(3306, [
    ['mysql', '', 'mysql'],
    ['root', 'password', 'mysql'],
    ['admin', 'admin', 'mysql'],
    ['admin', '', 'mysql'],
    ['mysql', 'mysql', 'mysql']
  ], { allowPublicKeyRetrieval: true }),
  postgres: [
    // unix sockets come first, since connecting over one usually needs no password. linux has it in /var/run/postgresql, and postgres.app and homebrew have it in /tmp
    ...['/var/run/postgresql', '/tmp'].filter(host => fs.existsSync(host)).flatMap(host => [...new Set([osUser || 'postgres', 'postgres'])].map(user => ({ host, port: 5432, user, database: 'postgres' }))),
    ...localLogins(5432, [
      ['postgres', ' ', 'postgres'],
      ['postgres', 'admin', 'postgres'],
      ['admin', 'admin', 'postgres'],
      ['admin', 'postgres', 'postgres'],
      ['postgres', 'postgres', 'postgres']
    ])
  ]
}

multiDb.setup = require('./lib/setup')(multiDb)

let shared = null // a promise for the connection that the whole app shares

// makes the shared connection and returns its db object. unlike calling multiDb, this throws if it cannot connect
multiDb.connect = async params => {
  if (shared) throw new Error('There is a shared connection already. Call endConnection() before calling connect() again, or use require(\'multi-db-driver\')(config) for a separate connection.')

  const connecting = shared = multiDb(params).then(async db => {
    const { endConnection } = db
    db.endConnection = async () => {
      forget()
      await endConnection()
    }
    const { error } = await db.query('select 1').catch(error => ({ error }))
    if (!error) {
      // an app that asks for the check refuses to serve from a database that has not had its migrations
      if (db.config[db.config.default].checkMigrations) {
        await db.checkMigrations().catch(async failure => {
          await db.endConnection() // the refusal leaves no shared connection behind
          throw failure
        })
      }
      return db
    }
    await db.endConnection() // the config's other databases may have connected
    throw error
  })
  const forget = () => { if (shared === connecting) shared = null } // which lets another shared connection be made
  connecting.catch(forget)
  return connecting
}

const sharedConnection = async () => {
  if (!shared) throw new Error('Cannot query: there is no shared connection. Call require(\'multi-db-driver\').connect(config) first.')
  return shared
}

multiDb.query = async (...args) => (await sharedConnection()).query(...args)
multiDb.transaction = async work => (await sharedConnection()).transaction(work)
multiDb.migrationStatus = async () => (await sharedConnection()).migrationStatus()
multiDb.migrate = async options => (await sharedConnection()).migrate(options)
multiDb.endConnection = async () => (await shared?.catch(() => {}))?.endConnection() // one that failed to connect has nothing to end

module.exports = multiDb
