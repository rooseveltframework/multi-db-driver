// sets up and tears down an app's database, for cli.js and for an app's own scripts
//
// creating and dropping users and databases connects as an admin, the first time a step needs one. dumping and loading uses the app's own credentials
//
// postgresql, mysql, and mariadb databases are dumped and loaded with their own command line tools, which need to be on the path
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { pipeline } = require('stream/promises')
const configFinder = require('./configFinder')
const loadDriver = require('./loadDriver')
const resolvePath = require('./resolvePath')

// empties a postgresql database, leaving its public schema as the server makes it
const emptyPostgres = `
  set local client_min_messages = warning;
  do $$
  declare schema_name name;
  begin
    for schema_name in select nspname from pg_namespace where nspname !~ '^pg_' and nspname <> 'information_schema' loop
      execute format('drop schema %I cascade', schema_name);
    end loop;
    perform lo_unlink(oid) from pg_largeobject_metadata;
  end $$;
  create schema public;
  grant usage on schema public to public;
  comment on schema public is 'standard public schema';
`

// runs a command that reads from the input file and writes to the output file, if they are given. if it fails, what it wrote to stderr is thrown, except for warnings about options that it ignored
//
// passwords go to it in env, since other users of the machine can see its args
function run (command, args, env, { input, output } = {}) {
  const files = [input ? fs.openSync(input) : 'ignore', output ? fs.openSync(output, 'w') : 'ignore']
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: [...files, 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    child.on('error', e => reject(e.code === 'ENOENT' ? Object.assign(new Error(`${command} was not found on the path, and is needed for this`), { code: 'ENOENT' }) : e))
    child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr.replace(/^.*unknown variable 'loose-.*\s*/gm, '').trim() || `${command} exited with code ${code}`)))
  }).finally(() => {
    for (const file of files) if (file !== 'ignore') fs.closeSync(file)
  })
}

module.exports = multiDb => async params => {
  const config = configFinder(params, Object.keys(multiDb.drivers), true)
  const engine = config.default
  const regular = config[engine].config || {}
  const isMysql = engine === 'mysql' || engine === 'mariadb'
  const serverless = engine === 'pglite' || engine === 'sqlite' // files, which have no users

  // the mariadb driver can also connect to a mysql server, which without tls needs this for the first login of each user since the server started
  const withPublicKey = credentials => engine === 'mariadb' && credentials ? { allowPublicKeyRetrieval: true, ...credentials } : credentials

  let admin // a promise for the admin connection
  const asAdmin = () => (admin ??= multiDb({
    mergeConfig: false,
    default: engine,
    [engine]: { config: withPublicKey(config[engine].config), adminConfig: withPublicKey(config[engine].adminConfig) },
    admin: true,
    guessCredentials: config.guessCredentials ?? true,
    loggerConfig: { ...config.loggerConfig, error: false } // the step that needs the connection throws why it failed
  }))
  const query = async (sql, params) => (await (await asAdmin()).query(sql, params)).rows

  // calls work with a db object that is connected with exactly the credentials given
  async function connectAs (credentials, work) {
    const db = await multiDb({
      mergeConfig: false,
      default: engine,
      [engine]: { config: withPublicKey(credentials), migrations: config[engine].migrations },
      guessCredentials: false,
      questionMarkParamsForPostgres: config.questionMarkParamsForPostgres,
      loggerConfig: { log: false, ...config.loggerConfig, error: false }
    })
    try {
      await db.query('select 1') // throws if it could not connect
      return await work(db)
    } finally {
      await db.endConnection()
    }
  }

  // names and passwords are quoted into statements such as create user, which cannot have params
  function quote (text, mark) {
    if (text == null) throw new Error(`the ${engine} section of the config needs a user and a database`)
    const escaped = isMysql && mark === '\'' ? String(text).replaceAll('\\', '\\\\') : String(text)
    return mark + escaped.replaceAll(mark, mark + mark) + mark
  }
  const quoteName = name => quote(name, isMysql ? '`' : '"')
  const quoteValue = value => quote(value, '\'')
  const mysqlUser = user => `${quoteValue(user)}@'%'` // who can connect from any host, since the app may not run on the server's

  // the path of a pglite database, which is a folder, or of a sqlite database, which is a file
  function pathOf (database) {
    if (!database) throw new Error(`the ${engine} section of the config needs a database`)
    return resolvePath(database)
  }
  const exists = database => fs.existsSync(engine === 'pglite' ? path.join(pathOf(database), 'PG_VERSION') : pathOf(database))
  function checkExists (database) {
    if (!exists(database)) throw new Error(`there is no ${engine} database at ${pathOf(database)}. Create it first, with setup.createDatabase() or cli.js --create`)
  }

  // runs one of the database server's own command line tools
  function runTool (command, args, database, { host, port, user, password, socketPath }, files) {
    if (!isMysql) return run(command, [...args, '-h', host || 'localhost', '-p', String(port || 5432), '-U', user, database], { PGPASSWORD: password || '' }, files)
    const server = socketPath ? ['-S', socketPath] : ['--protocol=tcp', '-h', host || 'localhost', '-P', String(port || 3306)] // mysql's own tools ignore the port when the host is localhost unless they are told to use tcp
    return run(command, [...args, ...server, '-u', user, database], { MYSQL_PWD: password || '' }, files)
  }

  // every step is safe to run again
  const steps = {
    config,
    engine,

    // who the admin connection is, such as { user: 'postgres', host: '/var/run/postgresql', port: 5432 }, or null for pglite and sqlite
    async connectedAs () {
      if (serverless) return null
      await query('select 1') // throws if no admin could connect
      const { user, host, port } = (await asAdmin())[engine].credentials
      return { user, host: host || 'localhost', port }
    },

    async userExists (user = regular.user) {
      if (serverless) return true
      return (await query(isMysql ? 'select 1 from mysql.user where user = ?' : 'select 1 from pg_roles where rolname = $1', [user])).length > 0
    },

    // the owner of a database, or null if it is not there. only a postgresql database has an owner, so any other that is there is true
    async databaseOwner (database = regular.database) {
      if (serverless) return exists(database) || null
      if (isMysql) return (await query('select 1 from information_schema.schemata where schema_name = ?', [database])).length > 0 || null
      return (await query('select pg_get_userbyid(datdba) as owner from pg_database where datname = $1', [database]))[0]?.owner ?? null
    },

    // creates a user, or sets the password of one that is there
    async createUser ({ user = regular.user, password = regular.password } = {}) {
      if (serverless) return
      if (isMysql) {
        const identified = password == null ? '' : ` identified by ${quoteValue(password)}`
        await query(`create user if not exists ${mysqlUser(user)}${identified}`)
        if (identified) await query(`alter user ${mysqlUser(user)}${identified}`)
      } else {
        await query(`${await steps.userExists(user) ? 'alter' : 'create'} role ${quoteName(user)} with login${password == null ? '' : ` password ${quoteValue(password)}`}`)
      }
    },

    // creates a database that is not there, and lets its owner create things in it
    async createDatabase ({ database = regular.database, owner = regular.user } = {}) {
      if (serverless) {
        if (exists(database)) return
        fs.mkdirSync(path.dirname(pathOf(database)), { recursive: true })
        const driver = await loadDriver(multiDb.drivers[engine])
        if (engine === 'pglite') {
          const { PGlite } = driver
          const pglite = new PGlite(pathOf(database))
          await pglite.waitReady
          await pglite.close()
        } else {
          const Database = driver
          const sqlite = new Database(pathOf(database))
          sqlite.pragma('journal_mode = WAL') // lets the app read while it writes
          sqlite.close()
        }
      } else if (isMysql) {
        await query(`create database if not exists ${quoteName(database)}`)
        await query(`grant all privileges on ${quoteName(database)}.* to ${mysqlUser(owner)}`)
      } else {
        const current = await steps.databaseOwner(database)
        if (!current) await query(`create database ${quoteName(database)} with owner ${quoteName(owner)}`)
        else if (current !== owner) await query(`alter database ${quoteName(database)} owner to ${quoteName(owner)}`)
        await query(`grant all on database ${quoteName(database)} to ${quoteName(owner)}`)
        await connectAs({ ...(await asAdmin()).postgres.credentials, database }, db => db.query(`grant all on schema public to ${quoteName(owner)}`)) // the public schema can have an owner of its own, who has to let others create things in it
      }
    },

    // drops a database, after closing any connections to it, which would stop postgresql from dropping it
    async dropDatabase (database = regular.database) {
      if (!serverless) {
        if (!isMysql) await query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [database])
        await query(`drop database if exists ${quoteName(database)}`)
        return
      }

      // a mistake in the config must not delete a folder that is something else
      const file = pathOf(database)
      const isFolder = fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()
      if (isFolder && !(engine === 'pglite' && (exists(database) || !fs.readdirSync(file).length))) throw new Error(`${path.resolve(file)} is a folder that is not a ${engine} database, so it was not deleted`)
      const suffixes = engine === 'sqlite' ? ['', '-journal', '-shm', '-wal'] : [''] // sqlite can keep other files next to a database
      for (const suffix of suffixes) fs.rmSync(file + suffix, { recursive: true, force: true, maxRetries: 10 })
    },

    // drops a user, which postgresql refuses while the user still owns something
    async dropUser (user = regular.user) {
      if (!serverless) await query(isMysql ? `drop user if exists ${mysqlUser(user)}` : `drop role if exists ${quoteName(user)}`)
    },

    // writes a database's schema and data, or its schema alone, to a file. one that fails leaves the file as it was
    //
    // a postgresql dump leaves out who owns each thing and who else can use it, unless keepOwner is on, so that any user can load it. mode is the file's permissions, which it has from the start
    async dump (to, { database = regular.database, credentials = regular, schemaOnly = false, keepOwner = false, mode } = {}) {
      if (engine === 'pglite') throw new Error('PGlite databases cannot be dumped')
      if (serverless) checkExists(database)
      const out = resolvePath(to)
      if (!fs.existsSync(path.dirname(out))) throw new Error(`there is no folder at ${path.dirname(out)} to dump into`)
      const complete = `${out}.${process.pid}.tmp`
      const raw = `${out}.${process.pid}.raw.tmp`
      try {
        for (const file of [complete, raw]) fs.writeFileSync(file, '', { mode })
        if (serverless) {
          await run('sqlite3', [pathOf(database), schemaOnly ? '.schema' : '.dump'], {}, { output: complete })
        } else if (isMysql) {
          // leave out the server's transaction ids, which stop the dump from loading back into it, and statistics that mariadb servers do not have. loose makes a mysqldump that does not have one of these options ignore it
          await runTool('mysqldump', ['-r', complete, '--loose-set-gtid-purged=OFF', '--loose-column-statistics=0', ...(schemaOnly ? ['--no-data'] : [])], database, credentials)
        } else {
          await runTool('pg_dump', ['-f', raw, ...(schemaOnly ? ['--schema-only'] : []), ...(keepOwner ? [] : ['--no-owner', '--no-privileges'])], database, credentials)

          // leave out the \restrict and \unrestrict lines that pg_dump 17.6 and newer write, since older versions of psql refuse them. latin1 keeps every other byte as it is
          await pipeline(fs.createReadStream(raw, 'latin1'), async function * (chunks) {
            let unfinished = '' // the start of a line that ends in a later chunk
            for await (const chunk of chunks) {
              const end = chunk.lastIndexOf('\n') + 1
              if (end) yield (unfinished + chunk.slice(0, end)).replace(/^\\(un)?restrict [A-Za-z0-9]+\n/gm, '')
              unfinished = end ? chunk.slice(end) : unfinished + chunk
            }
            yield unfinished
          }, fs.createWriteStream(complete, 'latin1'))
        }
        fs.renameSync(complete, out)
      } finally {
        for (const file of [complete, raw]) fs.rmSync(file, { force: true })
      }
    },

    // runs the statements in a file, such as a schema or a dump, against a database, after emptying it if replace is on
    //
    // one that fails changes nothing in a postgresql or pglite database, unless transaction is off, which has psql run the statements one by one, since some cannot be in a transaction
    async load (from, { database = regular.database, credentials = regular, replace = false, transaction = true } = {}) {
      const input = resolvePath(from)
      if (!fs.existsSync(input)) throw new Error(`there is no file at ${input}`)
      if (serverless) checkExists(database)

      if (replace && engine === 'sqlite') {
        // the statements run in a database in memory, which then replaces the one in the file all at once
        const Database = await loadDriver(multiDb.drivers.sqlite)
        const memory = new Database(':memory:')
        try {
          memory.exec(fs.readFileSync(input, 'utf8'))
          await memory.backup(pathOf(database))
        } finally {
          memory.close()
        }
        return
      }
      if (replace && isMysql) {
        await connectAs({ ...credentials, database }, db => db.transaction(async tx => { // for its one connection, since these are saved at once even in a transaction
          await tx.query('set foreign_key_checks = 0')
          const { rows } = await tx.query('select table_name as name, table_type as type from information_schema.tables where table_schema = database()')
          for (const { name, type } of rows) await tx.query(`drop ${type === 'VIEW' ? 'view' : 'table'} ${quoteName(name)}`)
        }))
      }
      const first = replace && !isMysql ? emptyPostgres : ''

      if (!serverless) {
        try {
          if (isMysql) await runTool('mysql', [], database, credentials, { input })
          else await runTool('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...(transaction ? ['--single-transaction'] : []), ...(first ? ['-c', first] : []), '-f', input], database, credentials)
          return
        } catch (e) {
          if (e.code !== 'ENOENT') throw e
        }
      }

      // without the database server's own tool, the driver can run anything but what only that tool can, such as copy ... from stdin
      const statements = first + fs.readFileSync(input, 'utf8')
      await connectAs({ ...(isMysql && { multipleStatements: true }), ...credentials, database }, ({ [engine]: { db, pool } }) => db ? db.exec(statements) : pool.query(statements))
    },

    // runs the migrations in the config's folder of them that a database has not had yet, and returns them
    async migrate ({ database = regular.database, credentials = regular, log = () => {} } = {}) {
      if (serverless) checkExists(database)
      return connectAs({ ...credentials, database }, db => db.migrate({ log }))
    },

    // says which migrations are in the config's folder of them, and which of those a database has had
    async migrationStatus ({ database = regular.database, credentials = regular } = {}) {
      if (serverless) checkExists(database)
      return connectAs({ ...credentials, database }, db => db.migrationStatus())
    },

    // closes the admin connection, if there is one
    async close () {
      const db = await admin
      admin = undefined
      await db?.endConnection()
    }
  }
  return steps
}
