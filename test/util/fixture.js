// the databases that the tests use
//
// MULTI_DB_TEST_MODE is auto to test with the servers that are running on this machine (the default), docker to test with the ones that docker-compose.yml starts, or none to only test the engines that need no server
//
// each server's credentials can be overridden, such as with MULTI_DB_TEST_MYSQL_PORT or MULTI_DB_TEST_POSTGRES_ADMIN_PASSWORD
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const mode = process.env.MULTI_DB_TEST_MODE || 'auto'
const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'multi-db-driver-test-'))) // the folder that the tests write to

// each engine's name in logs, the admin its server has to have if it needs one, and the command that dumps it
const engines = {
  mariadb: { label: 'MariaDB', port: 3306, admin: { user: 'root', password: 'password', database: 'mysql' }, dumpCommand: 'mysqldump' },
  mysql: { label: 'MySQL', port: 3306, admin: { user: 'root', password: 'password', database: 'mysql' }, dumpCommand: 'mysqldump' },
  pglite: { label: 'PGlite' },
  postgres: { label: 'PostgreSQL', port: 5432, admin: { user: 'postgres', password: 'postgres', database: 'postgres' }, dumpCommand: 'pg_dump' },
  sqlite: { label: 'SQLite', dumpCommand: 'sqlite3' }
}

// each engine's section of a config. the tests create the user and the database that are in it
const configs = {}
for (const [engine, { port, admin }] of Object.entries(engines)) {
  if (!admin) {
    configs[engine] = { config: { database: path.join(scratch, `${engine}-database`) } }
    continue
  }
  const setting = (name, fallback) => process.env[`MULTI_DB_TEST_${engine}_${name}`.toUpperCase()] ?? fallback
  const server = { host: setting('host', 'localhost'), port: Number(setting('port', port)) }
  if (engine !== 'postgres') server.allowPublicKeyRetrieval = true // which a mysql server needs for a user's first login without tls since it started. the mariadb tests can use a mysql server too
  configs[engine] = { config: { ...server }, adminConfig: { ...server } }
  for (const field of ['user', 'password', 'database']) {
    configs[engine].config[field] = setting(field, `${engine}_multi_db_tests_${field}`)
    configs[engine].adminConfig[field] = setting(`admin_${field}`, admin[field])
  }
}

// the reason each server cannot be used, or null if it can. this is found out in a process of its own, since tests have to be defined before anything asynchronous can finish
const servers = Object.keys(engines).filter(engine => engines[engine].admin)
const problems = mode === 'none'
  ? Object.fromEntries(servers.map(engine => [engine, 'MULTI_DB_TEST_MODE is none']))
  : JSON.parse(spawnSync(process.execPath, [path.join(__dirname, 'probeServers.js'), JSON.stringify(servers.map(engine => [engine, configs[engine].adminConfig]))], { encoding: 'utf8' }).stdout)

for (const [engine, details] of Object.entries(engines)) {
  details.isServer = servers.includes(engine)
  details.isAvailable = !problems[engine] || mode === 'docker' // the tests of a server that should be there fail rather than being skipped
  details.canDump = details.isAvailable && !!details.dumpCommand && spawnSync(os.platform() === 'win32' ? 'where' : 'which', [details.dumpCommand]).status === 0
}

module.exports = { mode, scratch, engines, configs, problems }
