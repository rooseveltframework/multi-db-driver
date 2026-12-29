// runs an app's migrations, which are numbered files that each change the schema or the data of a database once
//
// the ones that a database has had are recorded in its schema_migrations table, each with a checksum of its file as it was when it ran
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const resolvePath = require('./resolvePath')

// finds a row if the table is there
const findTable = {
  default: 'select 1 from information_schema.tables where table_schema = database() and table_name = \'schema_migrations\'',
  pglite: 'select 1 where to_regclass(\'schema_migrations\') is not null',
  postgres: 'select 1 where to_regclass(\'schema_migrations\') is not null',
  sqlite: 'select 1 from sqlite_master where name = \'schema_migrations\''
}

const insert = placeholders => `insert into schema_migrations (id, checksum, applied_at) values (${placeholders})`
const record = { default: insert('?, ?, ?'), pglite: insert('$1, $2, $3'), postgres: insert('$1, $2, $3') }

// takes and releases a lock that one connection can have at a time, so that two processes do not run migrations on a database at once. mariadb and mysql share theirs between databases, and limit the length of its name
const mysqlLock = 'left(concat(\'migrations of \', database()), 64)'
const locks = {
  mariadb: [`select get_lock(${mysqlLock}, 31536000)`, `select release_lock(${mysqlLock})`],
  mysql: [`select get_lock(${mysqlLock}, 31536000)`, `select release_lock(${mysqlLock})`],
  postgres: ['select pg_advisory_lock(hashtext(\'schema_migrations\'))', 'select pg_advisory_unlock(hashtext(\'schema_migrations\'))']
}

// says which migrations are in a folder, in the order of their numbers, and which of them a database has had
async function status (query, folder) {
  if (!folder) throw new Error('the config does not say which folder the migrations are in')
  const applied = new Map()
  if ((await query(findTable)).rows.length) {
    const { rows } = await query('select id, checksum, applied_at from schema_migrations')
    for (const { id, checksum, applied_at: appliedAt } of rows) applied.set(id, { id, checksum, appliedAt: new Date(appliedAt) })
  }

  const migrations = fs.readdirSync(resolvePath(folder)).filter(name => /^\d.*\.[cm]?js$/.test(name)).map(name => {
    const file = path.resolve(resolvePath(folder), name)
    const { name: id } = path.parse(name)
    const source = fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n') // git can change the line endings on windows
    return { id, file, checksum: crypto.createHash('sha256').update(source).digest('hex'), appliedAt: applied.get(id)?.appliedAt ?? null }
  }).sort((a, b) => parseInt(a.id) - parseInt(b.id))
  const second = migrations.find(({ id }, i) => i > 0 && parseInt(id) === parseInt(migrations[i - 1].id))
  if (second) throw new Error(`more than one migration in ${folder} is numbered ${parseInt(second.id)}, so there is no saying which is first`)

  return {
    migrations,
    pending: migrations.filter(({ appliedAt }) => !appliedAt),
    changed: migrations.filter(({ id, checksum, appliedAt }) => appliedAt && applied.get(id).checksum !== checksum),
    unknown: [...applied.values()].filter(({ id }) => !migrations.some(migration => migration.id === id)) // such as from a newer version of the app
  }
}

// runs each migration that a database has not had yet, and returns them. the first one that fails stops the rest
//
// query runs on one connection, and transact calls work with a query that runs in a transaction on it
async function run ({ engine, folder, query, transact, log }) {
  const [lock, unlock] = locks[engine] || []
  if (lock) await query(lock)
  try {
    const { pending, changed } = await status(query, folder) // read once this has the lock, since another process can have just run them
    for (const { id } of changed) log(`Warning: ${id} has changed since it ran on this database, and will not run again.`)
    if (!pending.length) return []

    // all of them are loaded first, so that a mistake in one is found before any of them runs
    const loaded = await Promise.all(pending.map(async migration => {
      const module = await import(pathToFileURL(migration.file).href)
      const exported = module.default ?? module
      if (typeof exported.up !== 'function') throw new Error(`${migration.file} needs to export an up function`)
      return [migration, exported]
    }))

    await query('create table if not exists schema_migrations (id varchar(255) primary key, checksum varchar(64) not null, applied_at varchar(24) not null)')
    const ran = []
    for (const [{ id, file, checksum }, migration] of loaded) {
      const inTransaction = migration.transaction !== false
      const work = async query => {
        if ((await query('select id from schema_migrations')).rows.some(row => row.id === id)) return // another process ran it since, which sqlite has no lock to stop
        log(`Running ${id}${migration.description ? `: ${migration.description}` : ''}`)
        await migration.up({ query, log: message => log(`  ${message}`) })
        await query(record, [id, checksum, new Date().toISOString()])
        ran.push({ id, file, checksum })
      }
      try {
        await (inTransaction ? transact(work) : work(query))
      } catch (e) {
        if (!inTransaction) await query('rollback').catch(() => {}) // in case it began one of its own
        const isUndone = inTransaction && engine !== 'mariadb' && engine !== 'mysql' // which save each change to a schema at once, even in a transaction
        throw new Error(`${id} failed${isUndone ? ' and was rolled back, so the database is as it was before it' : ', and what it did before that can still be in place'}: ${e.message}`, { cause: e })
      }
    }
    return ran
  } finally {
    if (unlock) await query(unlock).catch(() => {}) // the server releases the lock of a connection that dropped
  }
}

module.exports = { run, status }
