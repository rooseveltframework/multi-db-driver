const { describe, it, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { execFile, spawnSync } = require('child_process')
const { setTimeout: wait } = require('timers/promises')
const { promisify } = require('util')
const loadDriver = require('../lib/loadDriver')
const multiDb = require('../multi-db-driver')
const reportPrerequisites = require('./util/reportPrerequisites')
const resolvePath = require('../lib/resolvePath')
const rewrite = require('../lib/queryParser')
const { mode, scratch, engines, configs } = require('./util/fixture')

// the tests decide which config files there are and whether this is development, rather than the environment that they run in
process.chdir(scratch)
process.env.MULTI_DB_DRIVER_CONFIG_FILE_SEARCH_ATTEMPTS = 1
delete process.env.MULTI_DB_DRIVER_CONFIG_LOCATION
delete process.env.NODE_ENV

// the logs and the output of the subprocesses they spawn are compared as plain text, so color is turned off for them: the test runner exports FORCE_COLOR when the terminal running the tests is a color one, node colors its console with it, and roosevelt-logger colors what it writes to a terminal
delete process.env.FORCE_COLOR
process.env.NO_COLOR = '1'

const inScratch = name => path.join(scratch, name)
const createTable = 'create table test_table (name varchar(64) primary key, description text)'
const insert = 'insert into test_table (name, description) values (?, ?)'
const select = 'select name, description from test_table order by name'
const people = [
  { name: 'magnus', description: 'chess master' },
  { name: 'nick', description: 'software engineer' },
  { name: 'tua', description: 'quarterback' }
]

// makes a config that connects to one engine alone, and logs nothing
const configFor = (engine, options) => ({ mergeConfig: false, default: engine, [engine]: configs[engine], loggerConfig: { log: false, warn: false, error: false }, ...options })

// calls work with a db object that is connected until work is done
async function withDb (config, work) {
  const db = await multiDb(config)
  try {
    return await work(db)
  } finally {
    await db.endConnection()
  }
}

// writes a file to the scratch folder and returns its path
function write (name, content) {
  fs.mkdirSync(path.dirname(inScratch(name)), { recursive: true })
  fs.writeFileSync(inScratch(name), typeof content === 'string' ? content : JSON.stringify(content))
  return inScratch(name)
}

// sets a property of an object, or deletes it if the value is undefined, until a test ends
function replace (t, object, key, value) {
  const original = object[key]
  const set = value => {
    if (value === undefined) delete object[key]
    else object[key] = value
  }
  set(value)
  t.after(() => set(original))
}

// records the warnings and errors that are logged until a test ends
function recordErrors (t) {
  const errors = []
  t.mock.method(process.stderr, 'write', text => errors.push(text))
  return errors
}

// replaces an engine's driver until a test ends with one that only connects with the credentials that accepts returns true for, and records the credentials and the queries that it is given
function fakeDriver (t, engine, accepts) {
  const tried = []
  const queries = []
  class Pool {
    constructor (credentials) {
      this.credentials = credentials
    }

    async connect () {
      tried.push(this.credentials)
      if (!accepts(this.credentials)) throw new Error('refused')
      return { release () {} }
    }

    async query (sql) {
      queries.push(sql)
      return { rows: [] }
    }

    async end () {}
    on () {}
  }
  const connect = credentials => new Pool(credentials)
  replace(t, multiDb.drivers, engine, { Pool, createPool: connect, createConnection: connect })
  return { tried, queries }
}

// runs node in a folder of the scratch folder and returns its exit code and what it printed
function runNode (folder, args, options) {
  fs.mkdirSync(inScratch(folder), { recursive: true })
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd: inScratch(folder), encoding: 'utf8', timeout: 60000, ...options, env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...options?.env } })
  return { status, stdout, stderr, output: stdout + stderr }
}

// runs cli.js in a folder that has a config file
function runCli (config, args, options) {
  write('cli/.multi-db-driver-config.json', config)
  return runNode('cli', [path.join(__dirname, '../cli.js'), ...args], options)
}

before(reportPrerequisites)

after(() => {
  process.chdir(os.tmpdir()) // windows cannot delete the working directory
  fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10 })
})

for (const [engine, { label, isServer, isAvailable, dumpCommand, canDump }] of Object.entries(engines)) {
  const config = configFor(engine)
  const { user, database } = configs[engine].config
  const isMysql = engine === 'mysql' || engine === 'mariadb'
  const isPostgres = engine === 'postgres' || engine === 'pglite'

  // drops the user and the database that a setup is for, and makes them again
  async function recreate (setup) {
    await setup.dropDatabase()
    await setup.dropUser()
    await setup.createUser()
    await setup.createDatabase()
  }

  describe(label, { skip: !isAvailable }, () => {
    let setup
    let db

    before(async () => {
      setup = await multiDb.setup(config)
      await recreate(setup)
      db = await multiDb(config)
    })

    beforeEach(async () => {
      await db.query('drop table if exists test_table')
      await db.query(createTable)
    })

    after(async () => {
      await db?.endConnection()
      await setup.dropDatabase()
      await setup.dropUser()
      await setup.close()
    })

    it('should insert, update, and delete rows', async () => {
      for (const person of people) await db.query(insert, Object.values(person))
      assert.deepEqual((await db.query(select)).rows, people)
      await db.query('update test_table set description = ? where name = ?', ['grandmaster', 'magnus'])
      await db.query('delete from test_table where name <> ?', ['magnus'])
      assert.deepEqual((await db.query(select)).rows, [{ name: 'magnus', description: 'grandmaster' }])
    })

    it('should insert an array of rows, each an array or an object', async () => {
      const [first, ...others] = people
      const insertObject = engine === 'sqlite' ? 'insert into test_table (name, description) values (@name, @description)' : insert // sqlite binds objects by name
      assert.deepEqual((await db.query(insertObject, [first])).rows, [])
      assert.deepEqual((await db.query(insert, others.map(Object.values))).rows, [])
      assert.deepEqual((await db.query(select)).rows, people)
    })

    it('should return the rows that inserting an array of rows returns', async t => {
      if (isMysql && !/mariadb/i.test((await db.query('select version() as version')).rows[0].version)) return t.skip('a mysql server cannot return rows from an insert')
      const { rows } = await db.query(`${insert} returning name`, people.map(Object.values))
      assert.deepEqual(rows, people.map(({ name }) => ({ name })))
    })

    it('should insert none of an array of rows if one of them cannot be', async () => {
      await assert.rejects(db.query(insert, [...people, people[0]].map(Object.values)), /duplicate|unique/i)
      assert.deepEqual((await db.query(select)).rows, [])
    })

    it('should insert one row whose first value is null', async () => {
      await db.query('insert into test_table (description, name) values (?, ?)', [null, 'magnus'])
      assert.deepEqual((await db.query(select)).rows, [{ name: 'magnus', description: null }])
    })

    it('should commit every query in a transaction', async () => {
      const result = await db.transaction(async tx => {
        await tx.query(insert, ['magnus', 'novice'])
        await tx.query({ default: insert }, people.slice(1).map(Object.values))
        await tx.query('update test_table set description = ? where name = ?', ['chess master', 'magnus'])
        return (await tx.query(select)).rows
      })
      assert.deepEqual(result, people)
      assert.deepEqual((await db.query(select)).rows, people)
    })

    it('should roll back a transaction that throws, or that has a query that fails', async () => {
      await assert.rejects(db.transaction(async tx => {
        await tx.query(insert, ['magnus', 'chess master'])
        throw new Error('stop')
      }), /stop/)
      await assert.rejects(db.transaction(async tx => {
        await tx.query(insert, ['magnus', 'chess master'])
        await tx.query('not sql')
      }), /syntax/i)
      assert.deepEqual((await db.query(select)).rows, [])
    })

    it('should throw the error from a query that fails', async () => {
      await assert.rejects(db.query('not sql'), /syntax/i)
      assert.deepEqual((await db.query(select)).rows, [])
    })

    it('should expose its driver and its connection', async () => {
      assert.equal(db.driver, multiDb.drivers[engine])
      assert.equal(db[engine].driver, multiDb.drivers[engine])
      for (const property of { mariadb: ['pool', 'conn'], mysql: ['pool', 'conn'], pglite: ['db'], postgres: ['pool', 'client'], sqlite: ['db'] }[engine]) assert.ok(db[engine][property])
      assert.equal(db[engine].username, user)
      assert.equal(db[engine].database, database)
      assert.ok(await db.testConnection())
    })

    it('should say why it cannot connect, without delay', async () => {
      const wrong = isServer ? { ...configs[engine].config, password: 'wrong' } : { database: inScratch('not-there') }
      const started = Date.now()
      await withDb(configFor(engine, { [engine]: { config: wrong } }), async db => {
        assert.equal(db[engine].pool || db[engine].db, undefined)
        await assert.rejects(db.query('select 1'), /it is not connected\. Connection attempts: .+: .*(denied|authentication failed|there is no database there|unable to open database file)/)
        assert.equal(await db.testConnection(), undefined)
      })
      assert.ok(Date.now() - started < 5000)
    })

    if (isServer) {
      it('should run queries at the same time', async () => {
        const sleep = isMysql ? 'select sleep(0.5)' : 'select pg_sleep(0.5)'
        const started = Date.now()
        await Promise.all([db.query(sleep), db.query(sleep)])
        assert.ok(Date.now() - started < 900)
      })

      it('should survive losing its connections', async () => {
        const getId = isMysql ? 'select connection_id() as id' : 'select pg_backend_pid() as id'
        await withDb(configFor(engine, { admin: true }), admin => withDb(config, async db => { // a connection of its own, since an error that crashes the process is only a failure of the test that connected
          const kill = async ([{ id }]) => {
            await admin.query(isMysql ? 'kill ?' : 'select pg_terminate_backend(?)', [id])
            await wait(100)
          }
          await assert.rejects(db.transaction(async tx => {
            await kill((await tx.query(getId)).rows)
            await tx.query(select)
          }))
          await kill((await db.query(getId)).rows)
          assert.deepEqual((await db.query(select)).rows, [])
        }))
      })

      it('should connect with common credentials when guessCredentials is on', { skip: mode !== 'docker' && 'a server that docker compose did not start can have other credentials' }, async t => {
        replace(t, multiDb.defaultCredentials, engine, multiDb.defaultCredentials[engine].map(guess => ({ ...guess, host: configs[engine].config.host })))
        await withDb(configFor(engine, { guessCredentials: true, [engine]: { config: { ...configs[engine].config, password: 'wrong' } } }), async db => {
          assert.equal(db[engine].username, configs[engine].adminConfig.user)
        })
      })
    }

    if (engine === 'postgres') {
      it('should close a connection that needs a password when there is none', async () => {
        const { password, ...withoutPassword } = configs.postgres.config
        await withDb(configFor(engine, { postgres: { config: withoutPassword } }), async db => assert.rejects(db.query('select 1'), /password must be a string/))
        await setup.createDatabase({ database: `${database}_other` })
        const started = Date.now()
        await setup.dropDatabase(`${database}_other`) // which waits for every connection that is logging in
        assert.ok(Date.now() - started < 5000)
      })
    }

    if (engine === 'mariadb') {
      it('should wait for a server that is still starting', async t => {
        const { host, port } = configs.mariadb.config
        const server = net.createServer(socket => socket.pipe(net.connect(port, host)).pipe(socket))
        t.after(() => server.close())
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)) // on any port that is free
        const { port: proxyPort } = server.address()
        await new Promise(resolve => server.close(resolve))
        const connecting = multiDb(configFor(engine, { mariadb: { config: { ...configs.mariadb.config, host: '127.0.0.1', port: proxyPort } } }))
        await wait(500)
        server.listen(proxyPort, '127.0.0.1')
        const waited = await connecting
        assert.deepEqual((await waited.query(select)).rows, [])
        await waited.endConnection()
      })
    }

    if (isPostgres) {
      it('should accept $1 placeholders, and the jsonb ? operator when its placeholders are left alone', async () => {
        await db.query('insert into test_table (name, description) values ($1, $2)', ['magnus', 'chess master'])
        assert.deepEqual((await db.query(select)).rows, [people[0]])
        const query = { default: 'select \'{"a": 1}\'::jsonb ? $1 as found', disableQuestionMarkParamsForPostgres: true }
        assert.deepEqual((await db.query(query, ['a'])).rows, [{ found: true }])
      })
    }
  })

  describe(`Setup for ${label}`, { skip: !isAvailable }, () => {
    let setup

    before(async () => {
      setup = await multiDb.setup(config)
    })

    beforeEach(() => recreate(setup))

    after(async () => {
      await setup.dropDatabase()
      await setup.dropUser()
      await setup.close()
    })

    it('should create a user and a database that are not there, leave ones that are, and drop them', async () => {
      await withDb(config, async db => {
        await db.query(createTable)
        await db.query(insert, Object.values(people[0]))
      })
      await setup.createUser()
      await setup.createDatabase()
      assert.equal(await setup.userExists(), true)
      assert.equal(await setup.databaseOwner(), engine === 'postgres' ? user : true)
      await withDb(config, async db => assert.deepEqual((await db.query(select)).rows, [people[0]]))

      await setup.dropDatabase()
      await setup.dropUser()
      assert.equal(await setup.databaseOwner(), null)
      assert.equal(await setup.userExists(), !isServer) // only a server has users
    })

    it('should say who the admin is', async () => {
      const { user, host, port } = configs[engine].adminConfig || {}
      assert.deepEqual(await setup.connectedAs(), isServer ? { user, host, port } : null)
    })

    if (isServer) {
      it('should set the password of a user that is there', async () => {
        await setup.createUser({ password: 'another password' })
        await withDb(config, async db => assert.equal(await db.testConnection(), undefined))
        await setup.createUser()
        await withDb(config, async db => assert.ok(await db.testConnection()))
      })

      it('should accept names and passwords that have quotes and backslashes in them', async () => {
        const quoted = { user: 'a \'user\' "with" `quotes`', password: '\\ and \' and " and `', database: 'a \'database\' "with" `quotes`' }
        await setup.createUser(quoted)
        await setup.createDatabase({ database: quoted.database, owner: quoted.user })
        await withDb(configFor(engine, { [engine]: { config: { ...configs[engine].config, ...quoted } } }), async db => assert.ok(await db.testConnection()))
        await setup.dropDatabase(quoted.database)
        await setup.dropUser(quoted.user)
      })

      it('should give a database that is there to another user, who does not need a password but does need a name', async () => {
        const other = `${user}_2`
        await setup.createUser({ user: other, password: null })
        await setup.createDatabase({ owner: other })
        assert.equal(await setup.userExists(other), true)
        assert.equal(await setup.databaseOwner(), isMysql ? true : other)
        await setup.dropDatabase()
        await setup.dropUser(other)
        assert.equal(await setup.userExists(other), false)
        await assert.rejects(setup.createUser({ user: null }), /needs a user and a database/)
      })
    }

    it('should run a file against any database, with or without the command line tool of its server', async t => {
      const other = `${database}_other`
      const file = write('load.sql', [
        createTable,
        'insert into test_table values (\'magnus\', \'chess master\')',
        engine === 'sqlite' ? 'select 1' : 'select repeat(\'x\', 2000000)', // more than a pipe can hold if nothing reads it
        isPostgres ? 'select \'{"a": 1}\'::jsonb ? \'a\'' : 'select 1'
      ].join(';\n') + ';\n')
      const mistaken = write('mistaken.sql', 'create table if not exists half_loaded (a integer);\nnot sql;')

      for (const PATH of [process.env.PATH, '']) {
        replace(t, process.env, 'PATH', PATH)
        await setup.createDatabase({ database: other })
        await setup.load(file, { database: other })
        await withDb(configFor(engine, { [engine]: { config: { ...configs[engine].config, database: other } } }), async db => assert.deepEqual((await db.query(select)).rows, [people[0]]))
        await withDb(config, async db => assert.rejects(db.query(select), /exist|no such table/))
        await assert.rejects(setup.load(mistaken), /syntax/i)
        if (isPostgres) await withDb(config, async db => assert.rejects(db.query('select * from half_loaded'), /exist/)) // the others do not undo what came before the mistake
        await assert.rejects(setup.load(inScratch('not-there.sql')), /there is no file at/)
        await setup.dropDatabase(other)
      }
    })

    it('should replace everything in a database with a file, with or without the command line tool of its server', async t => {
      const file = write('replacement.sql', `${createTable};\ninsert into test_table values ('magnus', 'chess master');\n`)
      const mistaken = write('mistaken.sql', `${createTable};\nnot sql;`)
      for (const PATH of [process.env.PATH, '']) {
        replace(t, process.env, 'PATH', PATH)
        await recreate(setup)
        await withDb(config, async db => {
          await db.query(createTable)
          await db.query('create table referring (name varchar(64), foreign key (name) references test_table (name))')
          await db.query('create view a_view as select name from test_table')
          await db.query(insert, ['someone', 'else'])
          if (!isPostgres) return
          await db.query('create schema another')
          await db.query('create table another.one (a integer)')
          await db.query('select lo_create(42)')
        })

        if (!isMysql) { // which cannot undo what came before the mistake
          await assert.rejects(setup.load(mistaken, { replace: true }), /syntax/i)
          await withDb(config, async db => assert.deepEqual((await db.query('select name from a_view')).rows, [{ name: 'someone' }]))
        }
        for (let i = 0; i < 2; i++) await setup.load(file, { replace: true })
        await withDb(config, async db => {
          assert.deepEqual((await db.query(select)).rows, [people[0]])
          await assert.rejects(db.query('select * from referring'), /exist|no such table/)
          await assert.rejects(db.query('select * from a_view'), /exist|no such table/)
          if (engine === 'sqlite') assert.deepEqual((await db.query('pragma journal_mode')).rows, [{ journal_mode: 'wal' }])
          if (!isPostgres) return
          assert.deepEqual((await db.query('select nspname from pg_namespace where nspname !~ \'^pg_\' order by nspname')).rows.map(({ nspname }) => nspname), ['information_schema', 'public'])
          assert.deepEqual((await db.query('select has_schema_privilege(\'pg_monitor\', \'public\', \'usage\') as others, count(oid)::int as large_objects from pg_largeobject_metadata')).rows, [{ others: true, large_objects: 0 }])
        })
      }
    })

    if (dumpCommand) {
      it('should dump a database to a file that any version of its command line tool can load, without an admin', { skip: !canDump }, async () => {
        const rows = [{ name: 'magnus', description: 'a line\nanother line\u2028and "another" \\ \'line\'' }]
        const { adminConfig, ...withoutAdmin } = configs[engine]
        const appSetup = await multiDb.setup(configFor(engine, { guessCredentials: false, [engine]: withoutAdmin }))
        const file = inScratch('dump.sql')
        await withDb(config, async db => {
          await db.query(createTable)
          await db.query(insert, rows.map(Object.values))
        })

        await appSetup.dump(file, { schemaOnly: true })
        assert.match(fs.readFileSync(file, 'utf8'), /create table/i)
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /another/)
        await appSetup.dump(file)
        assert.match(fs.readFileSync(file, 'utf8'), /another/)
        assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /^\\(un)?restrict /m) // which older versions of psql refuse
        if (os.platform() !== 'win32') { // which has no such permissions
          await appSetup.dump(file, { mode: 0o600 })
          assert.equal(fs.statSync(file).mode & 0o777, 0o600)
        }

        await recreate(setup)
        await appSetup.load(file)
        await withDb(config, async db => assert.deepEqual((await db.query(select)).rows, rows))
        await appSetup.close()
      })

      it('should leave the previous dump as it was when a dump fails', async t => {
        const file = write('dumps/previous.sql', 'the previous dump')
        await assert.rejects(setup.dump(inScratch('no-such-folder/dump.sql')), /there is no folder at .*no-such-folder/)
        assert.equal(fs.existsSync(inScratch('no-such-folder')), false)
        if (canDump) await assert.rejects(setup.dump(file, { database: 'not_there' }), ({ message }) => message.includes('not_there') && !message.includes('loose')) // the reason alone, without the warnings about options that mysqldump ignored
        replace(t, process.env, 'PATH', '')
        await assert.rejects(setup.dump(file), new RegExp(`${dumpCommand} was not found on the path`))
        assert.equal(fs.readFileSync(file, 'utf8'), 'the previous dump')
        assert.deepEqual(fs.readdirSync(inScratch('dumps')), ['previous.sql'])
      })
    }

    if (engine === 'postgres') {
      it('should dump a database that any user can load, or that keeps its owner and permissions', { skip: !canDump }, async () => {
        const other = `${user}_2`
        await setup.createUser({ user: other })
        await withDb(config, async db => {
          await db.query(createTable)
          await db.query(`grant select on test_table to ${other}`)
        })
        await setup.dump(inScratch('kept.sql'), { keepOwner: true })
        await setup.dump(inScratch('dump.sql'))
        const [kept, dump] = ['kept.sql', 'dump.sql'].map(file => fs.readFileSync(inScratch(file), 'utf8'))
        assert.match(kept, new RegExp(`owner to ${user}[^]*grant select on table public\\.test_table to ${other}`, 'i'))
        assert.doesNotMatch(dump, new RegExp(user))

        await setup.createDatabase({ owner: other })
        const credentials = { ...configs.postgres.config, user: other }
        await assert.rejects(setup.load(inScratch('kept.sql'), { credentials, replace: true }), /must be able to SET ROLE|must be member of role/)
        await setup.load(inScratch('dump.sql'), { credentials, replace: true })
        await withDb(configFor('postgres', { postgres: { config: credentials } }), async db => assert.deepEqual((await db.query(select)).rows, []))
        await setup.dropDatabase()
        await setup.dropUser(other)
      })

      it('should run statements that cannot be in a transaction when transaction is off', { skip: !canDump && 'it needs psql' }, async () => {
        const file = write('concurrently.sql', `${createTable};\ncreate index concurrently on test_table (description);\n`)
        await assert.rejects(setup.load(file), /cannot run inside a transaction block/)
        await setup.load(file, { transaction: false })
      })

      it('should keep every byte of a dump that is not utf-8', { skip: !canDump }, async t => {
        await withDb(config, async db => {
          await db.query(createTable)
          await db.query(insert, ['café', null])
        })
        replace(t, process.env, 'PGCLIENTENCODING', 'LATIN1')
        await setup.dump(inScratch('latin1.sql'))
        assert.ok(fs.readFileSync(inScratch('latin1.sql')).includes(Buffer.from('café', 'latin1')))
        await recreate(setup)
        await setup.load(inScratch('latin1.sql'))
        await withDb(config, async db => assert.deepEqual((await db.query(select)).rows, [{ name: 'café', description: null }]))
      })
    }

    if (!isServer) {
      it('should not drop a folder that is not a database', async () => {
        const file = write('source/app.js', 'the source code')
        for (const mistake of ['', './', './source']) await assert.rejects(setup.dropDatabase(mistake), /needs a database|is a folder that is not a/)
        assert.equal(fs.readFileSync(file, 'utf8'), 'the source code')
      })

      it('should say to create a database that is not there before it is loaded or dumped', async () => {
        await setup.dropDatabase()
        await assert.rejects(setup.load(write('load.sql', 'select 1;')), /there is no .+ database at .+ Create it first/)
        await assert.rejects(setup.dump(inScratch('dump.sql')), engine === 'pglite' ? /PGlite databases cannot be dumped/ : /Create it first/)
        assert.equal(fs.existsSync(database), false)
      })
    }

    if (engine === 'sqlite') {
      it('should create a database that can be read while it is written to, and drop the files that this can leave next to it', async () => {
        await withDb(config, async db => assert.deepEqual((await db.query('pragma journal_mode')).rows, [{ journal_mode: 'wal' }]))
        for (const suffix of ['-journal', '-shm', '-wal']) fs.writeFileSync(database + suffix, '')
        await setup.dropDatabase()
        assert.deepEqual(fs.readdirSync(scratch).filter(name => name.startsWith(path.basename(database))), [])
      })
    }
  })

  describe(`Migrations for ${label}`, { skip: !isAvailable }, () => {
    const createSteps = 'exports.up = ({ query }) => query("create table steps (step integer)")'
    const addStep = step => `exports.up = ({ query }) => query('insert into steps values (?)', [${step}])`
    const ids = migrations => migrations.map(({ id }) => id)
    const steps = async db => (await db.query('select step from steps order by step')).rows.map(({ step }) => step)
    let setup

    before(async () => {
      setup = await multiDb.setup(config)
    })

    beforeEach(() => recreate(setup))

    after(async () => {
      await setup.dropDatabase()
      await setup.dropUser()
      await setup.close()
    })

    // writes migrations to a folder and returns a config for a database that has them
    function withMigrations (folder, files, options) {
      for (const [name, source] of Object.entries(files)) write(`${engine}-${folder}/${name}`, source)
      return configFor(engine, { [engine]: { ...configs[engine], migrations: inScratch(`${engine}-${folder}`) }, ...options })
    }

    it('should run each migration once, in the order of their numbers', async () => {
      const migrating = withMigrations('order', {
        '1-create-steps.js': `${createSteps}\nexports.description = 'where the others write'`,
        '2-two.mjs': 'export async function up ({ query, log }) { await query("insert into steps values (?)", [2]); log("wrote 2") }',
        '10-ten.cjs': 'exports.up = async ({ query }) => { const { rows } = await query("select step from steps"); await query("insert into steps values (?)", [rows[0].step * 5]) }',
        'helper.js': 'throw new Error("it is not a migration")',
        '1-create-steps.sql': 'not a migration either'
      })
      const all = ['1-create-steps', '2-two', '10-ten']
      await withDb(migrating, async db => {
        const lines = []
        assert.deepEqual(ids((await db.migrationStatus()).pending), all)
        assert.deepEqual(ids(await db.migrate({ log: line => lines.push(line) })), all)
        assert.deepEqual(lines, ['Running 1-create-steps: where the others write', 'Running 2-two', '  wrote 2', 'Running 10-ten'])
        assert.deepEqual(await steps(db), [2, 10])
        assert.deepEqual(await db.migrate(), [])

        const { migrations, pending, changed, unknown } = await db.migrationStatus()
        assert.deepEqual([ids(migrations), pending, changed, unknown], [all, [], [], []])
        for (const { appliedAt } of migrations) assert.ok(Math.abs(Date.now() - appliedAt) < 60000)
      })
    })

    it('should say which migrations have changed since they ran, and which it does not know', async () => {
      const migrating = withMigrations('changed', { '1-create-steps.js': `${createSteps}\n`, '2-two.js': addStep(2), '3-three.js': addStep(3) })
      await withDb(migrating, async db => {
        await db.migrate()
        write(`${engine}-changed/1-create-steps.js`, `${createSteps}\r\n`) // as git can check it out on windows
        write(`${engine}-changed/2-two.js`, addStep(20))
        fs.rmSync(inScratch(`${engine}-changed/3-three.js`))
        const { pending, changed, unknown } = await db.migrationStatus()
        assert.deepEqual([pending, ids(changed), ids(unknown)], [[], ['2-two'], ['3-three']])
        assert.ok(unknown[0].appliedAt instanceof Date)

        const lines = []
        assert.deepEqual(await db.migrate({ log: line => lines.push(line) }), [])
        assert.deepEqual(lines, ['Warning: 2-two has changed since it ran on this database, and will not run again.'])
        assert.deepEqual(await steps(db), [2, 3])
      })
    })

    it('should refuse a database that has not had its migrations, and warn about the ones that have changed or that it does not know', async t => {
      const warnings = recordErrors(t)
      const migrating = withMigrations('gate', { '1-create-steps.js': createSteps, '2-two.js': addStep(2), '3-three.js': addStep(3) }, { loggerConfig: { log: false, warn: true, error: false } })
      await withDb(migrating, async db => {
        await assert.rejects(db.checkMigrations(), /The database is missing 3 migrations this version of the app needs: 1-create-steps, 2-two, 3-three/)
        assert.deepEqual(warnings, [])
        await db.migrate()
        await db.checkMigrations() // it passes once the database has had them
        write(`${engine}-gate/2-two.js`, addStep(20))
        fs.rmSync(inScratch(`${engine}-gate/3-three.js`))
        await db.checkMigrations()
        const lines = warnings.join('')
        assert.match(lines, /2-two has changed since it was run on this database/)
        assert.match(lines, /3-three, which this version of the app does not know about/)
      })
    })

    it('should say so when the config asks for the check but has no migrations folder', async () => {
      await withDb(config, async db => {
        await assert.rejects(db.checkMigrations(), /nothing for checkMigrations to check, because the config does not say which folder the migrations are in/)
      })
      try {
        await assert.rejects(multiDb.connect({ ...config, [engine]: { ...config[engine], checkMigrations: true } }), /nothing for checkMigrations to check/)
      } finally {
        await multiDb.endConnection().catch(() => {})
      }
    })

    it('should refuse the shared connection when the config checks the migrations, and leave none behind when it refuses', async () => {
      const migrating = withMigrations('gate-shared', { '1-create-steps.js': createSteps, '2-two.js': addStep(2) })
      migrating[engine].checkMigrations = true
      try {
        await assert.rejects(multiDb.connect(migrating), /The database is missing 2 migrations/)
        migrating[engine].checkMigrations = false
        const db = await multiDb.connect(migrating) // the refusal left no shared connection behind
        assert.deepEqual(ids(await db.migrate()), ['1-create-steps', '2-two'])
        await db.endConnection()
        migrating[engine].checkMigrations = true
        const checked = await multiDb.connect(migrating) // and it passes once the database has had them
        await checked.endConnection()
      } finally {
        await multiDb.endConnection().catch(() => {})
      }
    })

    it('should not check the migrations when setting up a database, which runs them on purpose', async () => {
      const migrating = withMigrations('gate-setup', { '1-create-steps.js': createSteps })
      migrating[engine].checkMigrations = true
      const migratingSetup = await multiDb.setup(migrating)
      try {
        assert.deepEqual(ids(await migratingSetup.migrate()), ['1-create-steps'])
      } finally {
        await migratingSetup.close()
      }
    })

    it('should stop at a migration that fails, and roll it back if the database can', async () => {
      const files = { '1-create-steps.js': createSteps, '3-three.js': addStep(3) }
      const failing = withMigrations('failing', { ...files, '2-fails.js': 'exports.up = async ({ query }) => { await query("create table half_done (a integer)"); await query("not sql") }' })
      await withDb(failing, async db => {
        await assert.rejects(db.migrate(), isMysql ? /^Error: 2-fails failed, and what it did before that can still be in place: .*syntax/i : /^Error: 2-fails failed and was rolled back, so the database is as it was before it: .*syntax/i)
        assert.deepEqual(ids((await db.migrationStatus()).pending), ['2-fails', '3-three'])
        if (isMysql) await db.query('drop table half_done')
        else await assert.rejects(db.query('select * from half_done'), /exist|no such table/)
        assert.deepEqual(await steps(db), [])
      })
      await withDb(withMigrations('fixed', { ...files, '2-fails.js': addStep(2) }), async db => {
        assert.deepEqual(ids(await db.migrate()), ['2-fails', '3-three'])
        assert.deepEqual(await steps(db), [2, 3])
      })
    })

    it('should not run a migration in a transaction if it says not to, and leave none of its own open when it fails', async () => {
      const source = `${addStep(1).replace('(', 'async (').replace('=> ', '=> { await ')}; await query('begin'); await query('insert into steps values (2)'); throw new Error('stop') }\nexports.transaction = false`
      await withDb(withMigrations('no-transaction', { '1-create-steps.js': createSteps, '2-fails.js': source }), async db => {
        await assert.rejects(db.migrate(), /2-fails failed, and what it did before that can still be in place: stop/)
        await db.query('insert into steps values (3)')
      })
      await withDb(config, async db => assert.deepEqual(await steps(db), [1, 3]))
    })

    if (engine !== 'pglite') { // which one process can use at a time
      it('should run each migration once when two processes run them at the same time', async () => {
        const slowly = step => `exports.up = async ({ query }) => { await new Promise(resolve => setTimeout(resolve, 200)); await query('insert into steps values (?)', [${step}]) }`
        const migrating = withMigrations('twice', { '1-create-steps.js': createSteps, '2-two.js': slowly(2), '3-three.js': slowly(3) })
        const script = `require(${JSON.stringify(require.resolve('../multi-db-driver'))})(${JSON.stringify(migrating)}).then(async db => { console.log((await db.migrate()).length); await db.endConnection() })`
        const runs = await Promise.all([1, 2].map(() => promisify(execFile)(process.execPath, ['-e', script], { cwd: scratch })))
        assert.equal(runs.reduce((total, { stdout }) => total + Number(stdout), 0), 3)
        await withDb(config, async db => assert.deepEqual(await steps(db), [2, 3]))
      })
    }

    it('should run none of them if one is missing what it needs, or shares its number', async () => {
      await withDb(withMigrations('incomplete', { '1-create-steps.js': createSteps, '2-empty.js': '' }), async db => {
        await assert.rejects(db.migrate(), /2-empty\.js needs to export an up function/)
        await assert.rejects(steps(db), /exist|no such table/)
      })
      await withDb(withMigrations('shared-number', { '1-create-steps.js': createSteps, '01-again.js': createSteps }), db => assert.rejects(db.migrate(), /more than one migration in .+ is numbered 1/))
      await withDb(config, db => assert.rejects(db.migrationStatus(), /does not say which folder the migrations are in/))
    })

    it('should run them from a script that sets up a database, and know which ones a dump of it has had', async () => {
      const migrating = withMigrations('from-setup', { '1-create-steps.js': createSteps, '2-two.js': addStep(2) })
      const migratingSetup = await multiDb.setup(migrating)
      const lines = []
      assert.deepEqual(ids(await migratingSetup.migrate({ log: line => lines.push(line) })), ['1-create-steps', '2-two'])
      assert.equal(lines.length, 2)
      if (canDump) {
        await migratingSetup.dump(inScratch('migrated.sql'))
        await recreate(setup)
        await migratingSetup.load(inScratch('migrated.sql'))
      }
      assert.deepEqual((await migratingSetup.migrationStatus()).pending, [])
      assert.deepEqual(await migratingSetup.migrate(), [])
      await migratingSetup.close()
    })
  })

  describe(`CLI for ${label}`, { skip: !isAvailable }, () => {
    const cliConfig = { default: engine, [engine]: { ...configs[engine], schema: write('schema.sql', `${createTable};`) } }

    // runs a command that should succeed
    function run (...args) {
      const { status, output } = runCli(cliConfig, [...args, '--yes'])
      assert.equal(status, 0, output)
    }

    it('should create a database with --create, replacing one that is there', async () => {
      for (let i = 0; i < 2; i++) {
        run('--create')
        await withDb(config, async db => {
          assert.deepEqual((await db.query(select)).rows, [])
          await db.query(insert, ['magnus', 'chess master'])
        })
      }
    })

    it('should run migrations with --migrate, or after creating a database with --create, and list them with --migration-status', async () => {
      const addColumn = write(`${engine}-cli/1-add-age.js`, 'exports.up = ({ query }) => query("alter table test_table add column age integer")')
      const migrating = { ...cliConfig, [engine]: { ...cliConfig[engine], migrations: path.dirname(addColumn) } }
      const runs = [['--migration-status'], ['--migrate', '--yes'], ['--migrate'], ['--create', '--yes'], ['--migration-status']].map(args => runCli(migrating, args))
      assert.deepEqual(runs.map(({ status }) => status), [0, 0, 0, 0, 0], runs.map(({ output }) => output).join('\n'))
      const [before, migrate, again, create, after] = runs.map(({ stdout }) => stdout)
      assert.match(before, /1-add-age has not run yet/)
      assert.match(migrate, /Running 1-add-age/)
      assert.doesNotMatch(again, /Running|Proceed/)
      assert.match(create, /Running 1-add-age/)
      assert.match(after, /1-add-age ran at \d{4}-/)

      write(`${engine}-cli/1-add-age.js`, '// changed')
      assert.match(runCli(migrating, ['--migration-status']).output, /1-add-age has changed since it ran/)
      fs.renameSync(addColumn, addColumn.replace('1-add-age', '2-other'))
      assert.match(runCli(migrating, ['--migration-status']).output, /2-other has not run yet[^]*1-add-age ran at .+, but it is not in /)
      await withDb(config, async db => assert.deepEqual((await db.query('select age from test_table')).rows, []))
      const { status, output } = runCli(cliConfig, ['--migrate', '--yes'])
      assert.equal(status, 1)
      assert.match(output, /does not say which folder the migrations are in/)
      run('--create')
      await withDb(config, db => db.query(insert, ['magnus', 'chess master']))
    })

    it('should run a file with --file', async () => {
      run('--file', write('insert.sql', 'insert into test_table values (\'nick\', \'software engineer\');'))
      await withDb(config, async db => assert.deepEqual((await db.query(select)).rows, people.slice(0, 2)))
    })

    it('should empty the database first with --replace, and run statements one by one with --no-transaction', async () => {
      run('--file', write('replacement.sql', `${createTable};\ninsert into test_table values ('magnus', 'chess master');\n`), '--replace')
      await withDb(config, async db => assert.deepEqual((await db.query(select)).rows, [people[0]]))
      if (engine === 'postgres' && canDump) run('--file', write('concurrently.sql', 'create index concurrently on test_table (description);'), '--no-transaction')
    })

    if (dumpCommand) {
      it('should dump a database with --dump-schema and --dump-data', { skip: !canDump }, () => {
        run('--dump-schema', 'schema.sql')
        run('--dump-data', 'data.sql')
        const [schema, data] = ['cli/schema.sql', 'cli/data.sql'].map(file => fs.readFileSync(inScratch(file), 'utf8'))
        assert.match(schema, /create table/i)
        assert.doesNotMatch(schema, /chess master/)
        assert.match(data, /create table/i)
        assert.match(data, /chess master/)
        if (engine !== 'postgres') return // the others have no owners
        assert.doesNotMatch(data, /owner to/i)
        run('--dump-data', 'data.sql', '--keep-owner')
        assert.match(fs.readFileSync(inScratch('cli/data.sql'), 'utf8'), /owner to/i)
      })
    }

    it('should exit with an error when a database cannot be dumped', () => {
      const { status, output } = runCli(cliConfig, ['--dump-data', 'dump.sql', '--yes'], { env: { PATH: '' } })
      assert.equal(status, 1)
      assert.match(output, dumpCommand ? /was not found on the path/ : /cannot be dumped/)
    })

    it('should drop a database with --destroy', async () => {
      run('--destroy')
      const setup = await multiDb.setup(config)
      assert.equal(await setup.databaseOwner(), null)
      assert.equal(await setup.userExists(), !isServer)
      await setup.close()
    })
  })
}

describe('CLI', () => {
  const database = inScratch('cli.sqlite')
  const config = { default: 'sqlite', sqlite: { config: { database } } }

  afterEach(() => fs.rmSync(database, { force: true }))

  it('should ask before it does anything', () => {
    for (const [input, status, isCreated] of [['yes\n', 0, true], [' Y \n', 0, true], ['what?\nno\n', 0, false], ['', 1, false]]) {
      const result = runCli(config, ['--create'], { input })
      assert.equal(result.status, status, result.output)
      assert.match(result.stdout, /This script will:/)
      assert.equal(fs.existsSync(database), isCreated)
      fs.rmSync(database, { force: true })
    }
  })

  it('should exit with an error that says what is wrong with its arguments', () => {
    for (const [args, problem] of [
      [[], /One of these commands is needed: --create, --destroy/],
      [['--crate', '--yes'], /Unsupported option: --crate\. Did you mean: --create\?/],
      [['--file'], /--file needs the path to a file after it/],
      [['--dump-data', '--yes'], /--dump-data needs the path to a file after it/],
      [['--file', 'not-there.sql', '--yes'], /there is no file at not-there\.sql/]
    ]) {
      const { status, stderr } = runCli(config, args)
      assert.equal(status, 1)
      assert.match(stderr, problem)
    }
  })

  it('should exit with an error when it cannot use its config or its schema', () => {
    for (const [mistaken, problem, env] of [
      ['{ not json', /Could not load the multi-db-driver config file .+\.multi-db-driver-config\.json/],
      [config, /Could not load the multi-db-driver config file .*not-there\.json/, { MULTI_DB_DRIVER_CONFIG_LOCATION: 'not-there.json' }],
      [{ ...config, default: '' }, /default must be one of/],
      [{ ...config, sqlite: { ...config.sqlite, schema: write('mistaken.sql', 'not sql;') } }, /syntax error/],
      [{ ...config, sqlite: { ...config.sqlite, schema: 'not-there.sql' } }, /there is no file at not-there\.sql/]
    ]) {
      const { status, stderr } = runCli(mistaken, ['--create', '--yes'], { env })
      assert.equal(status, 1)
      assert.match(stderr, problem)
    }
  })

  it('should print less when told to', () => {
    assert.notEqual(runCli(config, ['--create', '--yes']).stdout, '')
    assert.equal(runCli(config, ['--create', '--yes', '--suppress-logs']).output, '')
    assert.equal(runCli(config, ['--create', '--yes', '--enable-verbose']).stderr, '')
    assert.notEqual(runCli(config, ['--file', 'not-there.sql', '--yes']).stderr, '')
    assert.equal(runCli(config, ['--file', 'not-there.sql', '--yes', '--suppress-errors']).stderr, '')
  })
})

// what every engine has in common, for which sqlite stands in for all of them
describe('Queries', () => {
  const config = configFor('sqlite', { sqlite: { config: { database: inScratch('queries.sqlite') } } })
  let db

  before(async () => {
    fs.writeFileSync(config.sqlite.config.database, '')
    db = await multiDb(config)
    await db.query(createTable)
    await db.query(insert, people.map(Object.values))
  })

  after(() => db.endConnection())

  it('should run the sql that a query object has for the engine, or else its default', async () => {
    assert.deepEqual((await db.query({ default: 'not sql', postgres: 'not sql', sqlite: select })).rows, people)
    assert.deepEqual((await db.query({ default: select, postgres: 'not sql' })).rows, people)
  })

  it('should refuse a query that has no sql for the engine', async () => {
    for (const query of [{ postgres: select }, { sqlite: [select] }, {}, null, undefined, 1]) await assert.rejects(db.query(query), /db\.query called with neither a string nor an object with a sqlite or default query/)
  })

  it('should resolve to an error rather than throwing it when throwOnError is off', async t => {
    const errors = recordErrors(t)
    await withDb({ ...config, throwOnError: false, loggerConfig: { log: false } }, async db => {
      assert.match((await db.query('not sql', [1])).error.message, /syntax/)
      assert.match(errors.join(''), /SQLite query error.*not sql/s)
      assert.match((await db.query(1)).error.message, /neither a string nor an object/)
      assert.equal((await db.transaction(async () => { throw new Error('stop') })).error.message, 'stop')
      assert.match((await db.migrate()).error.message, /does not say which folder/)
    })
  })

  it('should resolve to what a postprocess function returns, with or without params before it', async () => {
    const getNames = (engine, { rows }) => [engine, rows.map(({ name }) => name)]
    assert.deepEqual(await db.query(select, getNames), ['sqlite', ['magnus', 'nick', 'tua']])
    assert.deepEqual(await db.query('select name from test_table where name = ?', ['nick'], getNames), ['sqlite', ['nick']])
  })

  it('should return the rows of any sqlite statement that has them, and what any other changed', async () => {
    const statement = 'with names as (select name from test_table) select name from names where name = ?'
    assert.deepEqual((await db.query(statement, ['nick'])).rows, [{ name: 'nick' }])
    assert.deepEqual(await db.transaction(async tx => (await tx.query(statement, ['nick'])).rows), [{ name: 'nick' }])
    assert.equal((await db.query('update test_table set name = name')).rows.changes, 3)
  })

  it('should pass the options in a sqlite config to its driver', async () => {
    await withDb({ ...config, sqlite: { config: { ...config.sqlite.config, readonly: true } } }, async db => {
      assert.deepEqual((await db.query(select)).rows, people)
      await assert.rejects(db.query('delete from test_table'), /readonly/)
    })
  })

  it('should leave ? alone in postgresql queries when questionMarkParamsForPostgres is off', async t => {
    const { queries } = fakeDriver(t, 'postgres', () => true)
    for (const questionMarkParamsForPostgres of [undefined, false]) await withDb(configFor('postgres', { questionMarkParamsForPostgres }), db => db.query('select ?', [1]))
    assert.deepEqual(queries, ['select $1', 'select ?'])
  })

  it('should not crash the process when a pglite database is broken', async () => {
    write('broken-pglite/PG_VERSION', 'not a version')
    await withDb(configFor('pglite', { pglite: { config: { database: inScratch('broken-pglite') } } }), db => assert.rejects(db.query('select 1'), /Cannot query PGlite: it is not connected/))
  })
})

describe('Config', () => {
  const database = write('config.sqlite', '')
  const sqlite = { config: { database } }
  const quiet = { log: false, warn: false, error: false }
  const [app, admin, common] = ['app', 'admin', 'common'].map(user => ({ user, password: 'secret', port: 5433 })) // for the fake driver
  const server = { config: app, adminConfig: admin }

  it('should find the nearest config file in the working directory or in one of the two above it', async t => {
    replace(t, process.env, 'MULTI_DB_DRIVER_CONFIG_FILE_SEARCH_ATTEMPTS', undefined)
    t.after(() => process.chdir(scratch))
    write('1/.multi-db-driver-config.json', { default: 'sqlite', sqlite, admin: 1 })
    write('1/2/3/4/.multi-db-config.json', { default: 'sqlite', sqlite, admin: 4 })
    for (const [folder, expected] of [['1/2/3/4', 4], ['1/2/3', 1], ['1', 1]]) {
      process.chdir(inScratch(folder))
      await withDb({ loggerConfig: quiet }, db => assert.equal(db.config.admin, expected))
    }
    fs.rmSync(inScratch('1/2/3/4/.multi-db-config.json'))
    process.chdir(inScratch('1/2/3/4'))
    await assert.rejects(multiDb({ loggerConfig: quiet }), /default must be one of .+, but it is missing, or no config was found/)
  })

  it('should merge params over the file that an environment variable names, and that over the nearest file', async t => {
    t.after(() => fs.rmSync(inScratch('.multi-db-driver-config.json')))
    write('.multi-db-driver-config.json', { default: 'sqlite', sqlite, throwOnError: 'nearest', admin: 'nearest', loggerConfig: quiet })
    replace(t, process.env, 'MULTI_DB_DRIVER_CONFIG_LOCATION', write('named.json', { throwOnError: 'named', admin: 'named' }))
    await withDb({ admin: 'params' }, ({ config }) => assert.deepEqual([config.default, config.throwOnError, config.admin], ['sqlite', 'named', 'params']))
    await withDb({ mergeConfig: false, default: 'sqlite', sqlite, loggerConfig: quiet }, ({ config }) => assert.equal(config.admin, undefined))
  })

  it('should only use the databases in the file that an environment variable names when it says not to merge', async t => {
    replace(t, process.env, 'MULTI_DB_DRIVER_CONFIG_LOCATION', write('named.json', { mergeConfig: false, default: 'sqlite', sqlite }))
    await withDb({ default: 'postgres', postgres: {}, throwOnError: 'params', loggerConfig: quiet }, ({ config }) => {
      assert.deepEqual([config.default, config.postgres, config.throwOnError], ['sqlite', undefined, 'params'])
    })
  })

  it('should log a config file that cannot be loaded, or refuse it when setting up a database', async t => {
    const errors = recordErrors(t)
    const params = { default: 'sqlite', sqlite, loggerConfig: { log: false } }
    for (const file of [inScratch('not-there.json'), write('not-json.json', '{')]) {
      process.env.MULTI_DB_DRIVER_CONFIG_LOCATION = file
      await withDb(params, () => {})
      await assert.rejects(multiDb.setup(params), /Could not load the multi-db-driver config file/)
    }
    delete process.env.MULTI_DB_DRIVER_CONFIG_LOCATION
    assert.equal(errors.join('').match(/Could not load the multi-db-driver config file/g).length, 2)
  })

  it('should refuse a default that is not an engine, or that has no section', async () => {
    for (const connect of [multiDb, multiDb.setup]) {
      await assert.rejects(connect({ mergeConfig: false, default: 'postgresql' }), /default must be one of .+, but it is "postgresql"\. Did you mean: postgres\?/)
      await assert.rejects(connect({ mergeConfig: false, default: 'pglite' }), /the config has no pglite section/)
    }
  })

  it('should warn once about each param that is probably a typo', async t => {
    const warnings = recordErrors(t)
    const config = {
      mergeConfig: false,
      default: 'sqlite',
      sqlite: { ...sqlite, config: { ...sqlite.config, pasword: '' }, shema: '' },
      guesCredentials: false,
      somethingOfTheApps: true,
      loggerConfig: { log: false, verbos: true }
    }
    for (let i = 0; i < 2; i++) await withDb(config, db => db.query({ sqlite: 'select 1', defalt: 'select 1' }))
    assert.deepEqual(warnings.join('').match(/Unsupported .*/g), [
      'Unsupported config param: guesCredentials. Did you mean: guessCredentials?',
      'Unsupported loggerConfig param: verbos. Did you mean: verbose?',
      'Unsupported sqlite param: shema. Did you mean: schema?',
      'Unsupported sqlite config param: pasword. Did you mean: password?',
      'Unsupported query param: defalt. Did you mean: default?'
    ])
  })

  it('should say when a config does not say where a database is, and what its typo probably is', async t => {
    const errors = recordErrors(t)
    for (const engine of ['pglite', 'sqlite']) {
      await withDb(configFor(engine, { [engine]: { config: { databse: database } }, loggerConfig: { log: false } }), db => assert.rejects(db.query('select 1'), /the config does not say where it is/))
      assert.match(errors.join(''), new RegExp(`Unsupported ${engine} config param: databse\\. Did you mean: database\\?`))
    }
  })

  it('should expand a ~ at the start of a path to the home directory, and leave anything else alone', () => {
    assert.equal(resolvePath('~'), os.homedir())
    assert.equal(resolvePath('~/a/../b'), path.join(os.homedir(), 'b'))
    for (const other of ['~a/b', './a/../b', ':memory:', undefined]) assert.equal(resolvePath(other), other)
  })

  it('should guess credentials always, only in development, or never, as guessCredentials says', async t => {
    replace(t, process.env, 'NODE_ENV', undefined)
    replace(t, multiDb.defaultCredentials, 'postgres', [{ ...common, port: 5432 }])
    const { tried } = fakeDriver(t, 'postgres', () => false)
    for (const [guessCredentials, NODE_ENV, isGuessing] of [
      [undefined, undefined, false],
      [undefined, 'production', false],
      [undefined, 'development', true],
      ['development', 'production', false],
      ['development', 'development', true],
      [true, 'production', true],
      [false, 'development', false],
      ['dev', 'development', false]
    ]) {
      if (NODE_ENV) process.env.NODE_ENV = NODE_ENV
      await withDb(configFor('postgres', { guessCredentials, postgres: server }), () => {})
      assert.deepEqual(tried.splice(0), isGuessing ? [app, common, admin] : [app], `${guessCredentials} in ${NODE_ENV}`)
    }
  })

  it('should warn when it connects with guessed credentials, and say why the configured ones failed', async t => {
    const warnings = recordErrors(t)
    replace(t, multiDb.defaultCredentials, 'postgres', [common])
    fakeDriver(t, 'postgres', ({ user }) => user === 'common')
    for (const [section, reason] of [[server, 'user app on localhost:5433: refused'], [{}, 'the postgres section of the config has no config']]) {
      await withDb(configFor('postgres', { guessCredentials: true, postgres: section, loggerConfig: { log: false } }), db => assert.equal(db.postgres.username, 'common'))
      assert.match(warnings.splice(0).join(''), new RegExp(`so it connected with guessed credentials instead: user common, .+ Reason: ${reason}`))
    }
  })

  it('should guess unix sockets before other postgresql servers, and databases that mariadb and mysql servers come with', () => {
    const { mariadb, mysql, postgres } = multiDb.defaultCredentials
    assert.deepEqual(postgres.map(({ host }) => host.startsWith('/')), postgres.map((guess, i) => i < postgres.length - 5))
    for (const { user, database } of [...mariadb, ...mysql]) if (['root', 'admin'].includes(user)) assert.equal(database, 'mysql')
  })

  it('should connect as the admin, to its own engine alone, when setting up a database', async t => {
    const mariadb = fakeDriver(t, 'mariadb', () => true)
    const postgres = fakeDriver(t, 'postgres', () => true)
    replace(t, process.env, 'MULTI_DB_DRIVER_CONFIG_LOCATION', write('named.json', { mergeConfig: false, default: 'mariadb', mariadb: server, postgres: server, loggerConfig: quiet }))
    const setup = await multiDb.setup()
    assert.equal((await setup.connectedAs()).user, 'admin')
    assert.deepEqual(mariadb.tried, [{ ...admin, allowPublicKeyRetrieval: true }]) // which the mariadb driver can need to log in to a mysql server without tls
    assert.deepEqual(postgres.tried, [])
    await setup.close()
  })

  it('should guess an admin when setting up a database, unless guessCredentials is off', async t => {
    fakeDriver(t, 'postgres', ({ user }) => user === 'common')
    replace(t, multiDb.defaultCredentials, 'postgres', [common])
    const config = configFor('postgres', { postgres: server })
    const guessing = await multiDb.setup(config)
    assert.equal((await guessing.connectedAs()).user, 'common')
    await guessing.close()
    const notGuessing = await multiDb.setup({ ...config, guessCredentials: false })
    await assert.rejects(notGuessing.connectedAs(), /Cannot query PostgreSQL: it is not connected\. Connection attempts: user admin on localhost:5433: refused/)
    await notGuessing.close()
  })

  it('should tell command line tools where the server is, but not put its password where other users can see it', { skip: os.platform() === 'win32' && 'windows cannot run the scripts that stand in for them' }, async t => {
    replace(t, process.env, 'PATH', inScratch('bin'))
    for (const [engine, command, options, expected] of [
      ['mysql', 'mysqldump', {}, /--loose-set-gtid-purged=OFF --loose-column-statistics=0 --protocol=tcp -h localhost -P 5433 -u app/],
      ['mysql', 'mysqldump', { socketPath: '/mysql.sock' }, /-S \/mysql\.sock -u app/],
      ['postgres', 'pg_dump', {}, /-h localhost -p 5433 -U app/]
    ]) {
      fs.chmodSync(write(`bin/${command}`, '#!/bin/sh\necho "$@" > "$2"\n'), 0o755) // its second argument is the file to dump to
      const setup = await multiDb.setup(configFor(engine, { [engine]: { config: { ...app, ...options, database: 'app' } } }))
      await setup.dump(inScratch('arguments.txt'))
      assert.match(fs.readFileSync(inScratch('arguments.txt'), 'utf8'), expected)
      assert.doesNotMatch(fs.readFileSync(inScratch('arguments.txt'), 'utf8'), /secret/)
      await setup.close()
    }
  })
})

// one connection for a whole app, for which sqlite stands in for every engine
describe('Shared connection', () => {
  const config = configFor('sqlite', { sqlite: { config: { database: inScratch('shared.sqlite') } } })

  beforeEach(() => fs.writeFileSync(config.sqlite.config.database, ''))
  afterEach(() => multiDb.endConnection())

  it('should be usable from another file, even one that was loaded before it connected', async () => {
    const { add, all } = require(write('model.js', `
      const { query, transaction } = require(${JSON.stringify(require.resolve('../multi-db-driver'))})
      module.exports = {
        add: number => transaction(async tx => (await tx.query('insert into t values (?) returning a', [number])).rows),
        all: async () => (await query('select a from t')).rows
      }
    `))
    const db = await multiDb.connect(config)
    await db.query('create table t (a integer)')
    assert.deepEqual(await add(42), [{ a: 42 }])
    assert.deepEqual(await all(), [{ a: 42 }])
  })

  it('should run migrations', async () => {
    write('shared-migrations/1-create-t.js', 'exports.up = ({ query }) => query("create table t (a integer)")')
    await multiDb.connect({ ...config, sqlite: { ...config.sqlite, migrations: inScratch('shared-migrations') } })
    assert.equal((await multiDb.migrationStatus()).pending.length, 1)
    assert.equal((await multiDb.migrate()).length, 1)
    assert.deepEqual((await multiDb.query('select a from t')).rows, [])
  })

  it('should refuse queries before it connects and after it has ended', async () => {
    await multiDb.endConnection()
    await assert.rejects(multiDb.query('select 1'), /no shared connection/)
    await assert.rejects(multiDb.transaction(async () => {}), /no shared connection/)
    await assert.rejects(multiDb.migrate(), /no shared connection/)
    const db = await multiDb.connect(config)
    await multiDb.query('select 1')
    await multiDb.endConnection()
    assert.equal(db.sqlite.db.open, false)
    await assert.rejects(multiDb.query('select 1'), /no shared connection/)
  })

  it('should make a query wait while it is still connecting', async () => {
    const connecting = multiDb.connect(config)
    assert.deepEqual((await multiDb.query('select 1 as a')).rows, [{ a: 1 }])
    await connecting
  })

  it('should refuse to connect twice, until it is ended from either the module or the db object', async () => {
    const [first, second] = await Promise.allSettled([multiDb.connect(config), multiDb.connect(config)])
    assert.match(second.reason.message, /There is a shared connection already/)
    await first.value.endConnection()
    await multiDb.connect(config)
    await multiDb.endConnection()
    await multiDb.connect(config)
  })

  it('should be able to end while it is still connecting', async () => {
    const connecting = multiDb.connect(config)
    await multiDb.endConnection()
    assert.equal((await connecting).sqlite.db.open, false)
    await multiDb.connect(config)
  })

  it('should stay connected when an earlier connection is ended again', async () => {
    const earlier = await multiDb.connect(config)
    await earlier.endConnection()
    await multiDb.connect(config)
    await earlier.endConnection()
    assert.deepEqual((await multiDb.query('select 1 as a')).rows, [{ a: 1 }])
  })

  it('should throw when it cannot connect, leaving nothing connected, and be able to try again', async t => {
    const close = t.mock.method(require('better-sqlite3').prototype, 'close')
    const failing = { ...config, default: 'pglite', pglite: { config: { database: inScratch('not-there') } } }
    await assert.rejects(multiDb.connect(failing), /PGlite: it is not connected/)
    assert.equal(close.mock.callCount(), 1) // the other database in the config, which did connect
    await assert.rejects(multiDb.connect({ ...failing, throwOnError: false }), /PGlite: it is not connected/)
    await assert.rejects(multiDb.connect({ ...config, default: 'postgresql' }), /default must be one of/)
    await multiDb.connect(config)
  })
})

describe('Loading drivers', () => {
  const module = JSON.stringify(require.resolve('../multi-db-driver'))

  it('should load a driver from the app, or from the dependencies of multi-db-driver if the app does not have it', async t => {
    write('app/package.json', { name: 'app' })
    write('app/node_modules/pg/index.js', 'module.exports = { isCopyOfApp: true }')
    process.chdir(inScratch('app'))
    t.after(() => process.chdir(scratch))
    assert.deepEqual(await loadDriver('pg'), { isCopyOfApp: true })
    assert.equal(await loadDriver('better-sqlite3'), require('better-sqlite3'))
  })

  it('should load a driver that is an es module when node cannot require one', () => {
    const { stdout } = runNode('app', ['--no-experimental-require-module', '-e', `require(${JSON.stringify(require.resolve('../lib/loadDriver'))})('mariadb').then(({ createPool }) => console.log(typeof createPool))`])
    assert.equal(stdout, 'function\n')
  })

  it('should say which package is not installed, or why one could not be loaded', async t => {
    await assert.rejects(loadDriver('@not-there/package/path'), /^Error: @not-there\/package is not installed\. Run: npm i @not-there\/package$/)
    await assert.rejects(loadDriver('not-there/path'), /^Error: not-there is not installed\. Run: npm i not-there$/)
    await assert.rejects(loadDriver(write('broken.js', 'throw new Error("it needs a newer node")')), /broken\.js could not be loaded: it needs a newer node$/)

    const errors = recordErrors(t)
    replace(t, multiDb.drivers, 'sqlite', 'not-there')
    await withDb(configFor('sqlite', { loggerConfig: { log: false } }), db => assert.rejects(db.query('select 1'), /Cannot query SQLite: not-there is not installed/))
    assert.match(errors.join(''), /Cannot use SQLite: not-there is not installed/)
  })

  it('should log each driver that could not be loaded when loggerConfig turns verbose on', () => {
    for (const verbose of [true, false]) {
      const { stdout } = runNode('app', ['-e', `
        const multiDb = require(${module})
        multiDb.drivers.mariadb = 'not-there'
        multiDb(${JSON.stringify(configFor('sqlite', { loggerConfig: { log: false, error: false, verbose } }))})
      `])
      assert.equal(/mariadb driver not-there could not be loaded/.test(stdout), verbose)
    }
  })

  it('should treat a script of the app that is named cli.js as part of the app', () => {
    const { output } = runNode('app', [write('app/cli.js', `
      require(${module})(${JSON.stringify(configFor('sqlite', { sqlite: { config: { database: ':memory:' } } }))}).then(async db => {
        await db.query('create table t (a integer)')
        await db.query('insert into t values (?)', [42])
        console.log(JSON.stringify((await db.query('select a from t where a = ?', [42])).rows))
        await db.query('not sql').catch(() => console.log('threw'))
      })
    `)])
    assert.equal(output, '[{"a":42}]\nthrew\n')
  })

  it('should load for a user who has no name, as some containers have', t => {
    const file = require.resolve('../multi-db-driver')
    t.mock.method(os, 'userInfo', () => { throw new Error('no such user') })
    replace(t, require.cache, file, undefined)
    assert.ok(require(file).defaultCredentials.postgres.every(({ user }) => user))
  })
})

describe('Placeholders in postgresql and pglite queries', () => {
  for (const [name, query, expected] of [
    ['number them in order', 'select * from t where a = ? and b = ?', 'select * from t where a = $1 and b = $2'],
    ['leave the rest of a query as it was written', 'SELECT "MixedCase".Id FROM MixedCase WHERE x = ?', 'SELECT "MixedCase".Id FROM MixedCase WHERE x = $1'],
    ['ignore strings, quoted identifiers, and comments', 'select \'what?\', \'it\'\'s ?\', "we?ird" from t -- why?\nwhere a = ? /* a /* nested ? */ comment? */', 'select \'what?\', \'it\'\'s ?\', "we?ird" from t -- why?\nwhere a = $1 /* a /* nested ? */ comment? */'],
    ['honor the backslash escapes in an E string', 'select E\'a\\\' ?\', ?', 'select E\'a\\\' ?\', $1'],
    ['ignore dollar-quoted bodies', 'select $$ body ? $$, $fn$ ? $fn$, ?', 'select $$ body ? $$, $fn$ ? $fn$, $1'],
    ['leave the ?|, ?&, and @? operators alone', 'select a ?| array[?], b ?& array[?], c @? ? from t', 'select a ?| array[$1], b ?& array[$2], c @? $3 from t'],
    ['number the ones that are before another operator', 'select * from t where a like \'%\'||?||\'%\' and b && ?&&c', 'select * from t where a like \'%\'||$1||\'%\' and b && $2&&c'],
    ['ignore a string or a comment that has no end', 'select ?, \'what?', 'select $1, \'what?'],
    ['leave a query that has $1 placeholders alone', 'select * from t where a = $1 and b = ?', 'select * from t where a = $1 and b = ?']
  ]) it(`should ${name}`, () => assert.equal(rewrite(query), expected))
})
