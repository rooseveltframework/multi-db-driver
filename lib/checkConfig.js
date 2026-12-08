// throws when a config's default names no supported engine, or one with no section of its own in the config, since there is then nothing to connect to. without this it would surface later as a type error from deep inside whatever read the config first, which says nothing about the cause
module.exports = (config, engines) => {
  if (!engines.includes(config.default)) throw new Error(`multi-db-driver config's default must be one of ${engines.join(', ')}, but it is ${JSON.stringify(config.default)}.`)
  if (!config[config.default]) throw new Error(`multi-db-driver config's default is ${config.default}, but the config has no ${config.default} section to say how to connect to it.`)
}
