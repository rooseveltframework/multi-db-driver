// command line scripts that set up and tear down an app's database using lib/setup.js. see USAGE.md for what each command and flag does
const readline = require('readline')
const createLogger = require('./lib/createLogger')
const didYouMean = require('./lib/didYouMean')
const multiDb = require('./multi-db-driver')

const commands = ['--create', '--destroy', '--migrate', '--migration-status', '--file', '--dump-schema', '--dump-data']
const flags = ['--yes', '--replace', '--no-transaction', '--keep-owner', '--suppress-logs', '--suppress-errors', '--enable-verbose']
const args = process.argv.slice(2)

const loggerConfig = {}
if (args.includes('--suppress-logs')) Object.assign(loggerConfig, { log: false, warn: false })
if (args.includes('--suppress-errors')) loggerConfig.error = false
if (args.includes('--enable-verbose')) loggerConfig.verbose = true
const logger = createLogger(loggerConfig)

for (const arg of args) {
  if (arg.startsWith('-') && ![...commands, ...flags].includes(arg)) logger.warn(`Unsupported option: ${arg}.${didYouMean(arg, [...commands, ...flags])}`)
}

const command = commands.find(name => args.includes(name))
const file = args[args.indexOf(command) + 1]
if (!command || (['--file', '--dump-schema', '--dump-data'].includes(command) && (!file || file.startsWith('-')))) {
  logger.error(command ? `${command} needs the path to a file after it.` : `One of these commands is needed: ${commands.join(', ')}`)
  process.exit(1)
}

// asks whether to go ahead until the answer is yes or no
async function ask (question) {
  if (args.includes('--yes')) return true
  console.log(`\nThis script will:\n${question}`)
  const answers = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'Proceed? (yes or no) 🤔 ' })
  answers.prompt()
  for await (const answer of answers) {
    if (/^\s*y(es)?\s*$/i.test(answer)) return true
    if (/^\s*no?\s*$/i.test(answer)) return false
    answers.prompt()
  }
  throw new Error('the question was not answered. Use --yes to skip it')
}

;(async () => {
  let setup
  try {
    setup = await multiDb.setup(Object.keys(loggerConfig).length ? { loggerConfig } : undefined)
    const { config: { user, database } = {}, schema, migrations } = setup.config[setup.engine]
    const serverless = setup.engine === 'pglite' || setup.engine === 'sqlite' // which have no users
    const migrate = () => setup.migrate({ log: message => logger.log('🏃', message) })
    const transaction = !args.includes('--no-transaction')

    if (command === '--create') {
      if (!await ask(`↳🗑️  Drop database ${database}${serverless ? '' : ` and user ${user}`}\n↳🎂 Create ${serverless ? '' : `user ${user} and `}database ${database}${schema ? `\n↳🏃 Run queries from ${schema} against database ${database}` : ''}${migrations ? `\n↳🏃 Run the migrations in ${migrations} against database ${database}` : ''}`)) return
      await setup.dropDatabase()
      await setup.dropUser()
      logger.log('🎂', `Creating fresh ${serverless ? '' : `${user} user and `}${database} database...`)
      await setup.createUser()
      await setup.createDatabase()
      if (schema) await setup.load(schema, { transaction })
      if (migrations) await migrate()
      logger.log('✅', `${serverless ? 'Database' : `User ${user}, database`} ${database}${schema ? `, and schema from ${schema}` : ''} created successfully.`)
    } else if (command === '--destroy') {
      if (!await ask(`↳🗑️  Drop database ${database}${serverless ? '' : ` and user ${user}`}`)) return
      logger.log('💀', `Dropping ${serverless ? '' : `${user} user and `}${database} database if they exist...`)
      await setup.dropDatabase()
      await setup.dropUser()
    } else if (command === '--migrate') {
      const { pending } = await setup.migrationStatus()
      if (pending.length && !await ask(`↳🏃 Run ${pending.map(({ id }) => id).join(', ')} against database ${database}`)) return
      await migrate()
      logger.log('✅', `Database ${database} has had every migration in ${migrations}.`)
    } else if (command === '--migration-status') {
      const { migrations: all, changed, unknown } = await setup.migrationStatus()
      for (const { id, appliedAt } of all) logger.log(appliedAt ? '✅' : '⏳', `${id} ${appliedAt ? `ran at ${appliedAt.toISOString()}` : 'has not run yet'}`)
      for (const { id } of changed) logger.warn('⚠️', `${id} has changed since it ran.`)
      for (const { id, appliedAt } of unknown) logger.warn('⚠️', `${id} ran at ${appliedAt.toISOString()}, but it is not in ${migrations}.`)
    } else if (command === '--file') {
      const replace = args.includes('--replace')
      if (!await ask(`${replace ? `↳🗑️  Empty database ${database}\n` : ''}↳🏃 Run queries from ${file} against database ${database}...`)) return
      logger.log('🏃', `Running queries from ${file}...`)
      if (serverless) await setup.createDatabase() // if it is not there yet
      await setup.load(file, { replace, transaction })
      logger.log('✅', `File ${file} imported successfully.`)
    } else {
      const schemaOnly = command === '--dump-schema'
      if (!await ask(`↳🥟 Dump ${database}'s schema${schemaOnly ? '' : ' and data'} to ${file}`)) return
      await setup.dump(file, { schemaOnly, keepOwner: args.includes('--keep-owner') })
      logger.log('✅', `${database}'s schema${schemaOnly ? '' : ' and data'} dumped successfully to ${file}.`)
    }
  } catch (e) {
    logger.error(e)
    process.exitCode = 1
  } finally {
    await setup?.close()
  }
})().then(() => process.exit())
