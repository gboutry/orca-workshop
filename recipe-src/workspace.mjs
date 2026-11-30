// Bundled into each lifecycle command by generate-recipe.mjs. No npm runtime dependencies.
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { request } from 'node:http'

const phase = process.argv[1]
const input = phase === 'create' ? '' : readFileSync(0, 'utf8')
const payload = input ? JSON.parse(input) : {}
const instanceId = process.env.ORCA_VM_INSTANCE_ID
const fail = (message) => { throw new Error(message) }
if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,100}$/.test(instanceId ?? '')) fail('Missing or invalid Orca instance ID.')
if (!['create', 'destroy', 'suspend', 'resume'].includes(phase)) fail('Invalid lifecycle phase.')
if (phase !== 'create' && (payload.instanceId !== instanceId || payload.mode !== phase)) fail('Lifecycle payload does not match this instance and phase.')
const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local/state')
if (!isAbsolute(stateHome)) fail('XDG_STATE_HOME must be absolute.')
mkdirSync(stateHome, { recursive: true })
const root = join(realpathSync(stateHome), 'orca-workshop')
const privateDirectory = (path) => {
  try { mkdirSync(path, { mode: 0o700 }) } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) fail(`Not a private owned directory: ${path}`)
}
privateDirectory(root)
const directory = join(root, instanceId)
privateDirectory(directory)
const lock = join(directory, 'lifecycle.lock')
if (existsSync(lock) && !lstatSync(lock).isFile()) fail('Invalid lifecycle lock.')
if (process.argv[2] !== '--locked') {
  const result = spawnSync('flock', ['-w', '120', lock, process.execPath, ...process.execArgv, phase, '--locked'], { input, stdio: ['pipe', 'inherit', 'inherit'] })
  if (result.error) fail(result.error.message)
  process.exit(result.status ?? 1)
}

const statePath = join(directory, 'state.json')
const checkout = join(directory, 'checkout')
const project = checkout
let state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null
if (state && (state.schemaVersion !== 1 || state.instanceId !== instanceId)) fail('Unrecognised instance ownership record.')
const save = () => {
  writeFileSync(`${statePath}.new`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${statePath}.new`, statePath)
}
// Before prepared is recorded, no launch has been attempted. Interrupted setup
// can be retired without relying on a project lock that may not exist yet.
if (phase === 'destroy' && (!state || ['preparing', 'removed'].includes(state.status))) {
  if (!state && readdirSync(directory).some((name) => name !== 'lifecycle.lock')) fail('Unowned instance files; refusing cleanup.')
  state = { ...state, schemaVersion: 1, instanceId, status: 'removed' }
  save()
  console.error(`No active owned Workshop. Retained recovery state: ${directory}`)
  process.exit(0)
}
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...options })
  if (result.error) fail(`${command}: ${result.error.message}`)
  if (result.status !== 0) fail(`${command} ${args.slice(0, 3).join(' ')} failed (${result.status}): ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
const git = (path, ...args) => run('git', ['-C', path, ...args])
const workshop = (...args) => {
  console.error(`Workshop ${args[0]} (${instanceId})`)
  return run('workshop', ['--project', project, ...args])
}
const status = () => {
  const rows = workshop('list', '--no-headers').split('\n').map((line) => line.trim().split(/\s+/))
  const row = rows.find(([name]) => name === state.workshop)
  if (!row) fail('Owned Workshop definition is missing.')
  return row[1]
}
const requireOwnership = () => {
  if (!state) fail('No ownership record; refusing lifecycle operation.')
  if (lstatSync(project).isSymbolicLink()) fail('Workshop controller must not be a symlink.')
  if (readFileSync(join(project, '.workshop.lock'), 'utf8').trim() !== state.projectLock) fail('Workshop project identity changed; refusing lifecycle operation.')
}
// Removal by durable project ID avoids re-registering a checkout Orca may have
// already deleted. The CLI's --project path registers a project before removal.
const socket = [process.env.WORKSHOP_SOCKET, process.env.WORKSHOP && join(process.env.WORKSHOP, 'workshop.socket'), '/var/snap/workshop/common/workshop/workshop.socket', '/var/lib/workshop/workshop.socket'].filter(Boolean).find(existsSync)
const api = (method, path, body) => new Promise((resolve, reject) => {
  if (!socket) return reject(new Error('Cannot find the Workshop daemon socket.'))
  const req = request({ socketPath: socket, method, path, timeout: 30_000, headers: { 'content-type': 'application/json' } }, (res) => {
    let data = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => {
      data += chunk
      if (data.length > 4 * 1024 * 1024) req.destroy(new Error('Workshop response is too large.'))
    })
    res.on('error', reject)
    res.on('end', () => {
      try {
        const envelope = JSON.parse(data)
        if (res.statusCode < 200 || res.statusCode >= 300 || !['sync', 'async'].includes(envelope.type)) throw new Error(envelope.result?.message || `Workshop HTTP ${res.statusCode}`)
        resolve(envelope)
      } catch (error) { reject(error) }
    })
  })
  req.on('timeout', () => req.destroy(new Error('Workshop daemon request timed out.')))
  req.on('error', reject)
  req.end(body === undefined ? undefined : JSON.stringify(body))
})
const removeOwnedWorkshop = async () => {
  const projects = (await api('GET', '/v1/projects')).result
  if (!Array.isArray(projects)) fail('Invalid Workshop project list.')
  const registered = projects.find((entry) => entry.id === state.projectLock)
  if ((registered && registered.path !== project) || (!registered && !state.removalChange)) fail('Workshop daemon project identity does not match the owned checkout.')
  const path = `/v1/projects/${encodeURIComponent(state.projectLock)}/workshops`
  const installed = async () => {
    const listed = (await api('GET', `${path}?state=available`)).result
    if (!Array.isArray(listed?.workshops)) fail('Invalid Workshop instance list.')
    return listed.workshops.find((entry) => entry.name === state.workshop)
  }
  let current = registered ? await installed() : undefined
  if (current && !state.removalChange) {
    const started = await api('POST', path, { action: 'remove', names: [state.workshop] })
    if (typeof started.change !== 'string' || !/^[0-9]+$/.test(started.change)) fail('Workshop removal did not return a change ID.')
    state.removalChange = started.change
    save()
  }
  if (state.removalChange) {
    const deadline = Date.now() + 300_000
    while (true) {
      const change = (await api('GET', `/v1/changes/${state.removalChange}/wait?timeout=20s`)).result
      if (change.kind !== 'remove' || change['project-id'] !== state.projectLock) fail('Removal change does not belong to this Workshop project.')
      if (change.ready) {
        if (change.err || change.status !== 'Done') {
          // Keep in-flight changes across retries, but submit a fresh removal after a terminal failure.
          delete state.removalChange
          save()
          fail(`Workshop removal failed: ${change.err || change.status}`)
        }
        break
      }
      if (Date.now() >= deadline) fail('Workshop removal is still in progress; retry cleanup for this instance.')
    }
  }
  // Workshop discards its project record after the last instance is removed
  // when the project directory has already disappeared. The completed owned
  // removal change is still authoritative in that case.
  const after = (await api('GET', '/v1/projects')).result
  if (!Array.isArray(after)) fail('Invalid Workshop project list after removal.')
  if (!after.some((entry) => entry.id === state.projectLock)) return
  current = await installed()
  if (current) fail('Workshop removal was not confirmed.')
}
const result = () => {
  const info = workshop('info', state.workshop)
  const host = /^hostname:\s*(\S+)/m.exec(info)?.[1]
  const validHost = (value) => /^[a-zA-Z0-9][a-zA-Z0-9.-]*\.wp$/.test(value ?? '') && !value.includes('..')
  if (!validHost(host)) fail('Workshop did not return a valid .wp hostname.')
  const config = run('ssh', ['-G', '--', host])
  const canonical = /^hostname\s+(\S+)/m.exec(config)?.[1]
  if (!validHost(canonical)) fail('SSH did not resolve a valid canonical Workshop hostname.')
  const canonicalConfig = run('ssh', ['-G', '--', canonical])
  if (/^(proxycommand|proxyjump)\s+(?!none(?:\s|$))/m.test(`${config}\n${canonicalConfig}`)) fail('Refusing to override an existing SSH proxy.')
  const nc = run('sh', ['-c', 'command -v nc'])
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(nc)) fail('Install netcat at an absolute path without shell metacharacters.')
  const proxyCommand = `${nc} %h %p`
  run('ssh', ['-o', `ProxyCommand=${proxyCommand}`, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '--', canonical, 'true'])
  return {
    schemaVersion: 2,
    checkoutMode: 'provisioned-root',
    connection: { type: 'ssh', projectRoot: '/project', target: { label: `Workshop ${state.workshop} (${instanceId})`, host: canonical, port: 22, username: 'workshop', proxyCommand } },
    userData: { provider: 'workshop', instanceId }
  }
}

if (phase === 'create') {
  if (process.env.ORCA_RECIPE_RESULT_SCHEMA_VERSION !== '2') fail('This recipe requires Orca provisioned-root schema version 2.')
  const source = realpathSync(process.env.ORCA_REPO_PATH || fail('Missing source repository.'))
  const head = process.env.ORCA_REPO_REF_HEAD
  const branch = process.env.ORCA_REPO_BRANCH
  const remote = process.env.ORCA_REPO_URL
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head ?? '')) fail('Missing pinned source commit.')
  if (!branch || branch.startsWith('-')) fail('Missing workspace branch.')
  run('git', ['check-ref-format', '--branch', branch])
  // A local path does not establish cross-host identity. Never invent a remote for a user's repo.
  if (!remote || !/^(?:https?:\/\/|ssh:\/\/|[^/\s@:]+@[^/\s:]+:)/.test(remote)) fail('A network Git remote is required for Orca cross-host project identity.')
  if (/^https?:\/\/[^/]*@/i.test(remote) || /[\r\n]/.test(remote)) fail('Credential-bearing or invalid Git remote URL.')
  if (state && (state.source !== source || state.head !== head || state.branch !== branch || state.remote !== remote)) fail('Instance ID is already bound to a different workspace.')
  if (state?.status === 'removed') fail('This instance was removed; create a new workspace.')
  if (state?.status === 'preparing') fail('Interrupted checkout preparation; destroy this instance and use a new workspace.')
  if (!state) {
    if (existsSync(checkout)) fail('Instance has unowned files; refusing to overwrite them.')
    state = { schemaVersion: 1, instanceId, source, head, branch, remote, status: 'preparing' }
    save()
    run('git', ['clone', '--no-hardlinks', '--no-checkout', '--', source, checkout])
    git(checkout, 'cat-file', '-e', `${head}^{commit}`)
    git(checkout, 'checkout', '-B', branch, head)
    git(checkout, 'remote', 'set-url', 'origin', remote)
    if (git(checkout, 'ls-files', '--', '.workshop.lock')) fail('Committed .workshop.lock would reuse another Workshop project; remove it from Git first.')
    // No host-local transport is exposed to agents, even if the source used alternates.
    if (existsSync(join(checkout, '.git/objects/info/alternates'))) fail('Clone unexpectedly shares Git object storage.')
    // Keep Workshop's normal /project layout for SDK hooks and actions.
    const definitions = join(project, '.workshop')
    if (existsSync(definitions) && lstatSync(definitions).isSymbolicLink()) fail('Workshop configuration must not be a symlink.')
    let listing
    try {
      listing = workshop('list', '--no-headers')
    } catch (error) {
      if (!error.message.includes('not a project (no workshop files found)')) throw error
      throw new Error(
        `Workshop found no project definition in the checkout of base commit ${head}. ` +
        'In New workspace, use Branch from to select a commit that contains a Workshop definition. ' +
        'Uncommitted definition files from the source checkout are excluded.\n' + error.message,
        { cause: error }
      )
    }
    const rows = listing.split('\n').map((line) => line.trim().split(/\s+/)).filter(([name]) => name)
    const selected = process.env.ORCA_WORKSHOP_NAME || (rows.length === 1 ? rows[0][0] : '')
    if (!selected || !rows.some(([name]) => name === selected)) fail('Select one Workshop definition with ORCA_WORKSHOP_NAME.')
    state.workshop = selected
    state.projectLock = readFileSync(join(project, '.workshop.lock'), 'utf8').trim()
    state.status = 'prepared'
    save()
  }
  requireOwnership()
  let current = status()
  if (state.status === 'ready') {
    if (current === 'Stopped') workshop('start', state.workshop)
    else if (current !== 'Ready') fail(`Existing workspace Workshop is ${current}; refusing to recreate it.`)
  } else {
    if (current === 'Off') {
      state.status = 'launching'
      save()
      workshop('launch', state.workshop)
    } else if (!['Ready', 'Stopped'].includes(current)) fail(`Workshop is ${current}; inspect it before retrying.`)
    if (status() === 'Stopped') workshop('start', state.workshop)
    const info = await api('GET', `/v1/projects/${encodeURIComponent(state.projectLock)}/workshops/${encodeURIComponent(state.workshop)}`)
    if (!info.result.sdks?.some((sdk) => sdk.name === 'orca-storage')) fail('This recipe requires the orca-storage SDK (Store or sdkcraft try).')
    workshop('exec', '-I', state.workshop, '--', 'sh', '-c', `set -eu
for path in "$HOME/.config/orca" "$HOME/.orca" "$HOME/orca/workspaces"; do
  [ "$(findmnt -n -o TARGET -T "$path")" = "$path" ] || { echo "Missing dedicated Orca storage mount: $path" >&2; exit 1; }
done
if systemctl --user is-active --quiet orca-remote.service 2>/dev/null; then
  echo 'Use orca-storage without the standalone orca-remote SDK.' >&2
  exit 1
fi`)
    const checkedHead = workshop('exec', '-I', state.workshop, '--', 'git', '-C', '/project', 'rev-parse', 'HEAD')
    if (checkedHead !== head) fail('Workshop checkout does not match the pinned source commit.')
    state.status = 'ready'
    save()
  }
  console.log(JSON.stringify(result()))
} else {
  if (payload.recipeResult?.userData && (payload.recipeResult.userData.provider !== 'workshop' || payload.recipeResult.userData.instanceId !== instanceId)) fail('Lifecycle result belongs to another provider or instance.')
  if (phase === 'destroy') {
    if (!state) fail('No instance ownership record.')
    if (existsSync(project)) requireOwnership()
    await removeOwnedWorkshop()
    state.status = 'removed'
    save()
    console.error(`Workshop removed. Retained checkout and recovery state: ${directory}`)
  } else if (phase === 'suspend') {
    requireOwnership()
    const current = status()
    if (current === 'Ready') workshop('stop', state.workshop)
    else if (current !== 'Stopped') fail(`Cannot suspend Workshop in state ${current}.`)
  } else {
    requireOwnership()
    const current = status()
    if (current === 'Stopped') workshop('start', state.workshop)
    else if (current !== 'Ready') fail(`Cannot resume Workshop in state ${current}.`)
    console.log(JSON.stringify(result()))
  }
}
