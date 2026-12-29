const path = require('path')
const { createRequire } = require('module')
const { pathToFileURL } = require('url')

// loads a database driver from the app in the working directory, or from multi-db-driver's own dependencies if the app does not have it
module.exports = async name => {
  if (typeof name !== 'string') return name // it is loaded already

  for (const load of [createRequire(path.resolve('package.json')), require]) {
    try {
      return load(name)
    } catch (e) {
      if (e.code === 'ERR_REQUIRE_ESM') return import(pathToFileURL(load.resolve(name)).href) // an es module, on a version of node that cannot require one
      const isMissing = e.code === 'MODULE_NOT_FOUND' && e.message.includes(`'${name}'`)
      if (!isMissing) throw new Error(`${name} could not be loaded: ${e.message.split('\n')[0]}`, { cause: e })
    }
  }

  // the package to install is what comes before any path inside it, such as mysql2 for mysql2/promise
  const packageName = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
  throw new Error(`${packageName} is not installed. Run: npm i ${packageName}`)
}
