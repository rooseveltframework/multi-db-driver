# the image that npm run docker-test runs the tests in. docker-compose.yml mounts the source in it
FROM node:26-trixie-slim

# the command line tools that dump and load databases. postgresql's come from its own repository, which has the newest version of them, since pg_dump refuses to dump a server that is newer than itself
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends default-mysql-client postgresql-client sqlite3 \
  && rm -rf /var/lib/apt/lists/*

# debian's mysql client is the one from mariadb, which refuses the self-signed certificate of the mysql image unless it is told not to verify it
RUN mkdir -p /etc/mysql/conf.d \
  && printf '[client]\nssl-verify-server-cert=0\n' > /etc/mysql/conf.d/no-ssl-verify.cnf

WORKDIR /multi-db

# better-sqlite3 includes a binary for this platform, so --ignore-scripts skips compiling one
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

CMD ["npm", "test"]
