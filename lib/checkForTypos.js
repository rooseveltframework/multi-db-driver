const didYouMean = require('./didYouMean')

const warned = new Set() // each typo is only warned about once, since the same query can run often

// warns about each key of an object that is probably a typo of a supported one that is missing from it
module.exports = (logger, label, object, supported) => {
  for (const key of Object.keys(object || {})) {
    if (supported.includes(key)) continue
    const suggestion = didYouMean(key, supported.filter(name => !Object.hasOwn(object, name)))
    const warning = `Unsupported ${label}: ${key}.${suggestion}`
    if (!suggestion || warned.has(warning)) continue
    warned.add(warning)
    logger.warn(warning)
  }
}
