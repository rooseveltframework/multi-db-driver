const { mode, engines, problems } = require('./fixture')
const findDockerCompose = require('./dockerCompose')

// how to install each command that the dump tests need
const installHints = {
  mysqldump: 'sudo apt install default-mysql-client, brew install mysql-client, or choco install mysql',
  pg_dump: 'sudo apt install postgresql-client, brew install libpq, or choco install postgresql',
  sqlite3: 'sudo apt install sqlite3, brew install sqlite, or choco install sqlite'
}

// warns about the tests that this machine cannot run, and says what they need
module.exports = () => {
  const unusable = mode === 'none' ? [] : Object.entries(problems).filter(([, problem]) => problem)
  const commands = new Set(Object.values(engines).filter(({ isAvailable, dumpCommand, canDump }) => isAvailable && dumpCommand && !canDump).map(({ dumpCommand }) => dumpCommand))
  const warnings = []

  if (unusable.length) {
    const { missing } = mode === 'docker' ? {} : findDockerCompose()
    warnings.push(`These database servers could not be used${mode === 'docker' ? '' : ', so their tests will be skipped'}:

${unusable.map(([engine, problem]) => `  ${engines[engine].label.padEnd(12)}${problem}`).join('\n')}

npm run docker-test runs every test in containers.${missing ? ` ${missing}` : ''}

If a server refused the login, set MULTI_DB_TEST_<ENGINE>_ADMIN_USER and MULTI_DB_TEST_<ENGINE>_ADMIN_PASSWORD to credentials that it accepts.`)
  }
  if (commands.size) {
    warnings.push(`These commands are not on the path, so the tests that dump a database with them will be skipped:

${[...commands].map(command => `  ${command.padEnd(12)}${installHints[command]}`).join('\n')}`)
  }

  if (warnings.length) console.warn(`\n⚠️  ${warnings.join('\n\n')}\n`)
}
