const Logger = require('roosevelt-logger')

// makes a logger with the methods that a loggerConfig turns on or off
module.exports = loggerConfig => {
  const { log, warn, error, verbose } = loggerConfig || {}
  return new Logger({ methods: { info: log, warn, error, verbose } })
}
