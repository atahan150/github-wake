import { execFile } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { isGithubRepo } from './github.mjs'

function failure(code) {
  return Object.assign(new Error(code), { code })
}

function canExecute(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

async function listenLocal(port, handler) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw failure('invalid_port')
  const server = createServer(handler)
  return new Promise((resolve, reject) => {
    const onError = error => reject(failure(error.code === 'EADDRINUSE' ? 'port_in_use' : 'listen_failed'))
    server.once('error', onError)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError)
      resolve(server)
    })
  })
}

async function freePort() {
  const server = await listenLocal(0)
  const { port } = server.address()
  await closeLocal(server)
  return port
}

export function closeLocal(server) {
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(failure('close_failed')) : resolve())
    server.closeAllConnections()
  })
}

function githubRemote(address) {
  let repo = /^(?:[^@:\s/]+@)?github\.com:([^\s?#]+)$/i.exec(address)?.[1]
  if (!repo) {
    if (!/^(https|ssh):\/\//i.test(address) || address.includes('\\')) return null
    const url = URL.parse(address)
    if (!url || !['https:', 'ssh:'].includes(url.protocol) || url.hostname.toLowerCase() !== 'github.com' || url.search || url.hash) {
      return null
    }
    repo = url.pathname.slice(1)
  }
  repo = repo.replace(/\.git$/i, '')
  return isGithubRepo(repo) ? repo : null
}

function configRepo(config) {
  const origins = new Map()
  const remotes = new Map()
  let remote
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      const section = /^\[\s*remote(?:\s+"([^"]+)"|\.([^\]\s]+))\s*\]\s*(?:[#;].*)?$/i.exec(line)
      remote = section?.[1] ?? section?.[2]
      continue
    }
    if (!remote) continue
    const value = /^url\s*=\s*(?:"([^"\\]*)"|([^#;]*?))\s*(?:[#;].*)?$/i.exec(line)
    const name = value && githubRemote(value[1] ?? value[2])
    if (!name) continue
    const key = name.toLowerCase()
    if (!remotes.has(key)) remotes.set(key, name)
    if (remote === 'origin' && !origins.has(key)) origins.set(key, name)
  }
  const candidates = origins.size ? origins : remotes
  return candidates.size === 1 ? candidates.values().next().value : null
}

export function platform({
  os = process.platform, env = process.env, home = homedir(),
  executable = canExecute, execute = promisify(execFile), resources = process.resourcesPath
} = {}) {
  const windows = os === 'win32'
  const mac = os === 'darwin'
  const path = windows ? win32 : posix
  const data = windows ? (path.isAbsolute(env.LOCALAPPDATA || '') ? env.LOCALAPPDATA : path.join(home, 'AppData', 'Local'))
    : mac ? path.join(home, 'Library', 'Application Support')
    : path.isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME : path.join(home, '.local', 'share')
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(path.isAbsolute)
  if (!windows) dirs.push(path.join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin')
  if (mac) dirs.push('/opt/homebrew/bin')

  function resolve(name) {
    if (name !== 'orca' && name !== 'gh') throw failure('invalid_tool')
    const file = windows ? name + '.exe' : name === 'orca' && !mac ? 'orca-ide' : name
    const supplied = env.ORCA_CLI_COMMAND
    if (name === 'orca' && supplied && path.isAbsolute(supplied)
        && path.basename(supplied) === file && executable(supplied)) return supplied
    // Orca does not export its CLI to plugin workers on Windows; the running app's own copy comes first.
    const bundled = name === 'orca' && typeof resources === 'string' && path.isAbsolute(resources)
      ? [path.join(resources, 'bin')] : []
    const found = [...bundled, ...dirs].map(dir => path.join(dir, file)).find(executable)
    if (!found) throw failure(name + '_missing')
    return found
  }

  async function run(name, args, signal) {
    if (signal?.aborted) throw failure('cancelled')
    const file = resolve(name)
    if (!Array.isArray(args) || !args.every(arg => typeof arg === 'string')) throw failure('invalid_args')
    try {
      const { stdout, stderr } = await execute(file, args, {
        signal, env, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
        shell: false, windowsHide: true, encoding: 'utf8'
      })
      return { exit: 0, stdout, stderr }
    } catch (error) {
      if (signal?.aborted || error.code === 'ABORT_ERR') throw failure('cancelled')
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw failure('output_limit')
      if (error.killed) throw failure('timeout')
      // gh can return a useful HTTP response even when the process exits with 1.
      if (Number.isInteger(error.code) && error.code > 0) {
        return { exit: error.code, stdout: error.stdout, stderr: error.stderr }
      }
      throw failure(name + '_failed')
    }
  }

  const dataOverride = path.isAbsolute(env.GITHUB_WAKE_DATA_DIR || '') ? env.GITHUB_WAKE_DATA_DIR : null
  const dataDir = dataOverride ?? path.join(data, 'github-wake')
  const legacyDataDir = path.isAbsolute(env.POSTA_TETIK_DATA_DIR || '')
    ? env.POSTA_TETIK_DATA_DIR : dataOverride === null ? path.join(data, 'posta-tetik') : null
  const legacyDataFile = legacyDataDir === null ? null : path.join(legacyDataDir, 'posta-tetik.sqlite')
  function dataFile() {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    return path.join(dataDir, 'github-wake.sqlite')
  }
  function gitRepo(workspace) {
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) return null
    function readMetadata(file, optional = false) {
      const info = lstatSync(file, { throwIfNoEntry: !optional })
      if (!info) return null
      if (!info.isFile() || info.size > 1024 * 1024) throw failure('invalid_git_metadata')
      const resolved = realpathSync(file)
      const components = resolved.split(/[\\/]/)
      if (components.some(part => /^\.env(?:\.|$)|^\.secrets$|^id_(?:rsa|ed25519)$|\.(?:pem|p12)$/i.test(part)) ||
          components.some((part, i) => part === 'anahtarlar' && components[i - 1] === '.config')) {
        throw failure('invalid_git_metadata')
      }
      return readFileSync(resolved, 'utf8')
    }

    try {
      const marker = path.join(workspace, '.git')
      const info = lstatSync(marker)
      let gitDir = marker
      if (info.isFile()) {
        const pointer = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(readMetadata(marker))
        if (!pointer) return null
        gitDir = path.resolve(path.dirname(marker), pointer[1])
        const common = readMetadata(path.join(gitDir, 'commondir'), true)
        if (common !== null) {
          const relative = /^([^\r\n\0]+)\r?\n?$/.exec(common)
          if (!relative) return null
          gitDir = path.resolve(gitDir, relative[1])
        }
      } else if (!info.isDirectory()) return null
      return configRepo(readMetadata(path.join(gitDir, 'config')))
    } catch {
      return null
    }
  }
  return { dataDir, dataFile, legacyDataDir, legacyDataFile, resolve, run, listenLocal, freePort, gitRepo }
}
