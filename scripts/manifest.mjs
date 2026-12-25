import { closeLocal } from '../plugin/src/platform.mjs'

function validatePort(port, minimum) {
  if (!Number.isInteger(port) || port < minimum || port > 65535) throw new Error('invalid_port')
}

export function manifest(base, port) {
  validatePort(port, 1)
  const contributes = base.contributes ?? {}
  const otherServers = contributes.mcpServers?.filter(server => server.name !== 'github_wake') ?? []
  return { ...base, contributes: { ...contributes, mcpServers: [
    ...otherServers, { name: 'github_wake', url: 'http://127.0.0.1:' + port + '/mcp' }
  ] } }
}

export async function choosePort(platform, port, saved = null, newPort = false) {
  if (port !== undefined) validatePort(port, 0)
  if (newPort && port !== undefined) throw new Error('invalid_port_options')
  if (saved !== null && (port === saved || (port === undefined && !newPort))) return saved
  if (port === undefined || port === 0) {
    let candidate
    do candidate = await platform.freePort()
    while (candidate === saved)
    return candidate
  }
  await closeLocal(await platform.listenLocal(port))
  return port
}
