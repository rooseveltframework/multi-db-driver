const { spawnSync } = require('child_process')

const works = ([command, ...args]) => spawnSync(command, args, { stdio: 'ignore' }).status === 0

// finds docker compose, which is either a plugin for the docker command or a command of its own
//
// returns { command }, or { missing } which says what to install or start first
module.exports = () => {
  if (!works(['docker', '--version'])) return { missing: 'Docker is not installed. To install it, see https://docs.docker.com/get-started/get-docker/' }
  if (!works(['docker', 'info'])) return { missing: 'Docker is installed, but it is not running.' }
  const command = [['docker', 'compose'], ['docker-compose']].find(command => works([...command, 'version']))
  if (command) return { command }
  return {
    missing: `Docker Compose is not installed. It is included with Docker Desktop, or can be installed with:

  Debian/Ubuntu  sudo apt install docker-compose-v2 (or docker-compose-plugin if Docker came from Docker's own apt repo)
  Fedora/RHEL    sudo dnf install docker-compose
  Arch           sudo pacman -S docker-compose
  macOS          brew install docker-compose`
  }
}
