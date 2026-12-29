// command line scripts that set up and tear down an app's database using lib/setup.js. see USAGE.md for what each command and flag does
const readline = require('readline')
const createLogger = require('./lib/createLogger')
const didYouMean = require('./lib/didYouMean')
const multiDb = require('./multi-db-driver')

const commands = ['--create', '--destroy', '--file', '--dump-schema', '--dump-data']
const flags = ['--yes', '--suppress-logs', '--suppress-errors', '--enable-verbose']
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
if (!command || (!['--create', '--destroy'].includes(command) && (!file || file.startsWith('-')))) {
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
    const { config: { user, database } = {}, schema } = setup.config[setup.engine]
    const serverless = setup.engine === 'pglite' || setup.engine === 'sqlite' // which have no users

    if (command === '--create') {
      if (!await ask(`↳🗑️  Drop database ${database}${serverless ? '' : ` and user ${user}`}\n↳🎂 Create ${serverless ? '' : `user ${user} and `}database ${database}${schema ? `\n↳🏃 Run queries from ${schema} against database ${database}` : ''}`)) return
      await setup.dropDatabase()
      await setup.dropUser()
      logger.log('🎂', `Creating fresh ${serverless ? '' : `${user} user and `}${database} database...`)
      await setup.createUser()
      await setup.createDatabase()
      if (schema) await setup.load(schema)
      logger.log('✅', `${serverless ? 'Database' : `User ${user}, database`} ${database}${schema ? `, and schema from ${schema}` : ''} created successfully.`)
    } else if (command === '--destroy') {
      if (!await ask(`↳🗑️  Drop database ${database}${serverless ? '' : ` and user ${user}`}`)) return
      logger.log('💀', `Dropping ${serverless ? '' : `${user} user and `}${database} database if they exist...`)
      await setup.dropDatabase()
      await setup.dropUser()
    } else if (command === '--file') {
      if (!await ask(`↳🏃 Run queries from ${file} against database ${database}...`)) return
      logger.log('🏃', `Running queries from ${file}...`)
      if (serverless) await setup.createDatabase() // if it is not there yet
      await setup.load(file)
      logger.log('✅', `File ${file} imported successfully.`)
    } else {
      const schemaOnly = command === '--dump-schema'
      if (!await ask(`↳🥟 Dump ${database}'s schema${schemaOnly ? '' : ' and data'} to ${file}`)) return
      await setup.dump(file, { schemaOnly })
      logger.log('✅', `${database}'s schema${schemaOnly ? '' : ' and data'} dumped successfully to ${file}.`)
    }
  } catch (e) {
    logger.error(e)
    process.exitCode = 1
  } finally {
    await setup?.close()
  }
})().then(() => process.exit())
