// runs the tests in containers, for npm run docker-test
//
// any arguments are the command to run in the test container instead of npm test
const path = require('path')
const { spawnSync } = require('child_process')
const findDockerCompose = require('./dockerCompose')

const { command, missing } = findDockerCompose()
if (missing) {
  console.error(`❌ ${missing}\n\nUntil then, npm test runs every test that does not need a database server.`)
  process.exit(1)
}

// runs a docker compose command and returns its exit code
const compose = (...args) => spawnSync(command[0], [...command.slice(1), ...args], {
  cwd: path.join(__dirname, '../..'),
  env: { ...process.env, MULTI_DB_UID: process.getuid?.(), MULTI_DB_GID: process.getgid?.() }, // windows has no user ids, and does not need them
  stdio: 'inherit'
}).status ?? 1

process.exit(compose('build', 'test') || compose('run', '--rm', 'test', ...process.argv.slice(2)))
