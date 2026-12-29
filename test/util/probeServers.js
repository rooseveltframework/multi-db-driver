// logs in to each database server, and prints the reason each one cannot be used, or null if it can, as json
//
// usage: node probeServers.js '[["<engine>", { <credentials> }]]'
const connect = {
  mariadb: credentials => require('mariadb').createConnection({ ...credentials, connectTimeout: 2000 }),
  mysql: credentials => require('mysql2/promise').createConnection({ ...credentials, connectTimeout: 2000 }),
  async postgres (credentials) {
    const { Client } = require('pg')
    const client = new Client({ ...credentials, connectionTimeoutMillis: 2000 })
    await client.connect()
    return client
  }
}

Promise.all(JSON.parse(process.argv[2]).map(async ([engine, credentials]) => {
  try {
    const connection = await connect[engine](credentials)
    await connection.end()
    return [engine, null]
  } catch (e) {
    return [engine, `${credentials.host}:${credentials.port} ${(e.message || e.code).split('\n')[0]}`]
  }
})).then(problems => {
  console.log(JSON.stringify(Object.fromEntries(problems)))
  process.exit()
})
