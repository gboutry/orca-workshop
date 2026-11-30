import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const recipe = JSON.parse(await readFile(join(root, 'plugin/recipes/workshop-workspace.json'), 'utf8'))
const useStore = process.env.ORCA_STORAGE_SOURCE === 'store'
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stdout, stderr }))
    child.stdin.end(options.input)
  })
}
async function checked(command, args, options) {
  const result = await run(command, args, options)
  assert.equal(result.code, 0, `${command}: ${result.stderr}`)
  return result.stdout.trim()
}

test('dedicated recipe runs isolated clones over real SSH and safely removes only its own Workshop', { timeout: 900_000 }, async () => {
  const parent = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  await mkdir(parent, { recursive: true })
  const fixture = await mkdtemp(join(parent, 'orca-workspace-live-'))
  const source = join(fixture, 'source')
  const stateHome = join(fixture, 'state')
  const ids = ['workspace-a', 'workspace-b']
  let cleaned = false
  let failure
  const environment = (id) => ({ ...process.env, XDG_STATE_HOME: stateHome, ORCA_VM_INSTANCE_ID: id, ORCA_REPO_PATH: source, ORCA_REPO_URL: 'https://example.invalid/orca-workshop/live-fixture.git', ORCA_REPO_BRANCH: id, ORCA_REPO_REF_HEAD: head, ORCA_RECIPE_RESULT_SCHEMA_VERSION: '2' })
  const directory = (id) => join(stateHome, 'orca-workshop', id)
  const workshop = (id, ...args) => checked('workshop', ['--project', join(directory(id), 'checkout'), ...args])
  const lifecycle = (id, phase) => run('sh', ['-c', recipe[phase]], { env: environment(id), input: phase === 'create' ? undefined : JSON.stringify({ schemaVersion: 1, mode: phase, instanceId: id }) })
  let head
  try {
    if (useStore) {
      await cp(join(root, 'examples/codex/.workshop'), join(source, '.workshop'), { recursive: true })
    } else {
      await mkdir(join(source, '.workshop'), { recursive: true })
      const sdkSource = join(fixture, 'storage-sdk')
      await mkdir(sdkSource)
      await cp(join(root, 'sdks/orca-storage/sdkcraft.yaml'), join(sdkSource, 'sdkcraft.yaml'))
      await checked('sdkcraft', ['try', '--platform', 'universal'], { cwd: sdkSource })
      await writeFile(join(source, '.workshop/dev.yaml'), 'name: dev\nbase: ubuntu@24.04\nsdks:\n  - name: try-orca-storage\n  - name: codex\n')
    }
    await writeFile(join(source, 'README.md'), 'committed fixture\n')
    await checked('git', ['init', '-b', 'main', source])
    await checked('git', ['-C', source, 'remote', 'add', 'origin', 'https://example.invalid/orca-workshop/live-fixture.git'])
    await checked('git', ['-C', source, 'add', '.'])
    await checked('git', ['-C', source, '-c', 'user.name=Workshop Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initialize disposable fixture'])
    await checked('git', ['-C', source, 'checkout', '-b', 'local-only'])
    await writeFile(join(source, 'local-only.txt'), 'local-only commit\n')
    await checked('git', ['-C', source, 'add', 'local-only.txt'])
    await checked('git', ['-C', source, '-c', 'user.name=Workshop Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Unpushed local branch fixture'])
    head = await checked('git', ['-C', source, 'rev-parse', 'HEAD'])
    await checked('git', ['-C', source, 'checkout', 'main'])
    assert.notEqual(await checked('git', ['-C', source, 'rev-parse', 'HEAD']), head)
    await writeFile(join(source, 'README.md'), 'uncommitted host data\n')
    // Wait for both launches, including on failure, before cleanup starts.
    const created = await Promise.allSettled(ids.map(async (id) => {
      const result = await lifecycle(id, 'create')
      assert.equal(result.code, 0, result.stderr)
      return JSON.parse(result.stdout)
    }))
    for (const result of created) if (result.status === 'rejected') throw result.reason
    const connections = created.map((result) => result.value.connection)
    assert.notEqual(connections[0].target.host, connections[1].target.host)
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i], connection = connections[i]
      // SDK executables are added by Workshop's login profile, as for an Orca terminal shell.
      const output = await checked('ssh', ['-o', `ProxyCommand=${connection.target.proxyCommand}`, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '--', connection.target.host, 'bash -lc \'cd /project && printf "%s\\n" "$USER" && git rev-parse HEAD && git worktree list --porcelain && codex --version\''])
      assert.match(output, /^workshop\n/)
      assert.ok(output.includes(head))
      assert.match(output, /worktree \/project\n/)
      assert.match(output, /codex-cli /)
      if (useStore) {
        await workshop(ids[i], 'exec', '-I', 'dev', '--', 'sh', '-ec', 'command -v make; command -v g++; command -v python3')
      }
      assert.equal(await workshop(id, 'exec', '-I', 'dev', '--', 'cat', '/project/local-only.txt'), 'local-only commit')
      await workshop(id, 'exec', '-I', 'dev', '--', 'sh', '-c', 'printf "%s\\n" "$1" > /project/README.md', '_', id)
    }
    assert.equal(await readFile(join(source, 'README.md'), 'utf8'), 'uncommitted host data\n')
    assert.equal(await readFile(join(directory(ids[0]), 'checkout/README.md'), 'utf8'), `${ids[0]}\n`)
    assert.equal(await readFile(join(directory(ids[1]), 'checkout/README.md'), 'utf8'), `${ids[1]}\n`)
    assert.equal((await checked('git', ['-C', source, 'worktree', 'list', '--porcelain'])).split('worktree ').length - 1, 1)
    assert.equal((await lifecycle(ids[0], 'suspend')).code, 0)
    assert.match(await workshop(ids[0], 'list', '--no-headers'), /^dev\s+Stopped/)
    const resumed = await lifecycle(ids[0], 'resume')
    assert.equal(resumed.code, 0, resumed.stderr)
    assert.equal(JSON.parse(resumed.stdout).connection.target.host, connections[0].target.host)
    const removed = await lifecycle(ids[0], 'destroy')
    assert.equal(removed.code, 0, removed.stderr)
    assert.match(await workshop(ids[0], 'list', '--no-headers'), /^dev\s+Off/)
    assert.equal(await readFile(join(directory(ids[0]), 'checkout/README.md'), 'utf8'), `${ids[0]}\n`)
    assert.match(await workshop(ids[1], 'list', '--no-headers'), /^dev\s+Ready/)
    assert.equal(await workshop(ids[1], 'exec', '-I', 'dev', '--', 'cat', '/project/README.md'), ids[1])
    // Simulate Orca deleting its adopted checkout before the provider destroy step.
    await rm(join(directory(ids[1]), 'checkout'), { recursive: true })
    const secondRemoved = await lifecycle(ids[1], 'destroy')
    assert.equal(secondRemoved.code, 0, secondRemoved.stderr)
    assert.equal(JSON.parse(await readFile(join(directory(ids[1]), 'state.json'), 'utf8')).status, 'removed')
  } catch (error) {
    failure = error
    throw error
  } finally {
    const cleanup = await Promise.all(ids.map(async (id) => {
      const result = await lifecycle(id, 'destroy')
      if (result.code !== 0) console.error(`Retained fixture ${fixture}: ${result.stderr}`)
      return result.code === 0
    }))
    cleaned = cleanup.every(Boolean)
    if (cleaned) await rm(fixture, { recursive: true, force: true })
    if (!cleaned) {
      const error = new Error(`Workshop cleanup was not confirmed; retained ${fixture}`)
      throw failure ? new AggregateError([failure, error], 'Integration and cleanup failed') : error
    }
  }
})
