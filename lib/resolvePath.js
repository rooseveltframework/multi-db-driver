const os = require('os')
const path = require('path')

// expands a leading ~ to the current user's home directory, which a shell does not do for paths in a config file. anything else is left alone, such as sqlite's :memory:
module.exports = filePath => /^~($|[\\/])/.test(filePath) ? path.join(os.homedir(), filePath.slice(2)) : filePath
