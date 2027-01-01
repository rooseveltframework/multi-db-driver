const fs = require('fs')
const path = require('path')
const checkForTypos = require('./checkForTypos')
const createLogger = require('./createLogger')
const didYouMean = require('./didYouMean')
const resolvePath = require('./resolvePath')

// finds the config and checks it
//
// params are merged over the file named by MULTI_DB_DRIVER_CONFIG_LOCATION, which is merged over the nearest config file
//
// a config file that cannot be loaded is logged and skipped, or throws when strict is on
module.exports = (params, engines, strict) => {
  params ||= {}
  let logger = createLogger(params.loggerConfig)

  function load (file) {
    try {
      return JSON.parse(fs.readFileSync(file))
    } catch (e) {
      const message = `Could not load the multi-db-driver config file ${file}. ${e.message}`
      if (strict) throw new Error(message)
      logger.error(message)
    }
  }

  let config = params
  if (params.mergeConfig !== false) {
    const location = process.env.MULTI_DB_DRIVER_CONFIG_LOCATION
    const named = location ? load(resolvePath(location)) : undefined
    if (named?.mergeConfig === false) {
      // this file alone decides which databases to connect to, but params can still set the other options
      config = { ...named, ...Object.fromEntries(Object.entries(params).filter(([key]) => key !== 'default' && !engines.includes(key))) }
    } else {
      // look in the working directory, then in each directory above it
      const attempts = parseInt(process.env.MULTI_DB_DRIVER_CONFIG_FILE_SEARCH_ATTEMPTS)
      let nearest
      for (let i = 0; i < (attempts >= 0 ? attempts : 3); i++) {
        for (const name of ['.multi-db-config.json', '.multi-db-driver-config.json']) {
          const file = path.resolve('../'.repeat(i), name)
          if (!nearest && fs.existsSync(file)) nearest = load(file)
        }
      }
      config = { ...nearest, ...named, ...params }
    }
  }

  logger = createLogger(config.loggerConfig)
  checkForTypos(logger, 'config param', config, ['default', ...engines, 'admin', 'guessCredentials', 'loggerConfig', 'mergeConfig', 'questionMarkParamsForPostgres', 'throwOnError'])
  checkForTypos(logger, 'loggerConfig param', config.loggerConfig, ['log', 'warn', 'error', 'verbose'])
  for (const engine of engines) {
    checkForTypos(logger, `${engine} param`, config[engine], ['config', 'adminConfig', 'schema', 'migrations', 'checkMigrations'])
    for (const section of ['config', 'adminConfig']) checkForTypos(logger, `${engine} ${section} param`, config[engine]?.[section], ['host', 'port', 'user', 'password', 'database'])
  }

  if (!engines.includes(config.default)) throw new Error(`multi-db-driver config's default must be one of ${engines.join(', ')}, but it is ${JSON.stringify(config.default) ?? 'missing, or no config was found'}.${didYouMean(String(config.default), engines)}`)
  if (!config[config.default]) throw new Error(`multi-db-driver config's default is ${config.default}, but the config has no ${config.default} section to say how to connect to it.`)
  if (![true, false, 'development'].includes(config.guessCredentials ?? false)) logger.error(`guessCredentials must be true, false, or 'development', but it is ${JSON.stringify(config.guessCredentials)}, so credentials will not be guessed.`)
  return config
}
