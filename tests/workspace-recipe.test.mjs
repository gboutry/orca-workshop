import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const recipe = JSON.parse(readFileSync(join(root, 'plugin/recipes/workshop-workspace.json'), 'utf8'))
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', ...options })
const checked = (command, args, options) => {
  const result = run(command, args, options)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-workspace-recipe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(dir, 'source')
  const bin = join(dir, 'bin')
  mkdirSync(join(source, '.workshop'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(source, '.workshop/dev.yaml'), 'name: dev\nbase: ubuntu@24.04\nsdks:\n  - name: try-orca-storage\n')
  writeFileSync(join(source, 'file'), 'committed\n')
  const env = { ...process.env, HOME: dir, XDG_STATE_HOME: join(dir, 'state'), PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  checked('git', ['init', '-b', 'main', source], { env })
  checked('git', ['-C', source, 'add', '.'], { env })
  checked('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture'], { env })
  const head = checked('git', ['-C', source, 'rev-parse', 'HEAD'], { env })
  Object.assign(env, { ORCA_VM_INSTANCE_ID: 'workspace-a', ORCA_REPO_PATH: source, ORCA_REPO_URL: 'https://example.invalid/team/project.git', ORCA_REPO_BRANCH: 'task-a', ORCA_REPO_REF_HEAD: head, ORCA_RECIPE_RESULT_SCHEMA_VERSION: '2', TEST_SECRET: 'must-not-reach-children' })
  writeFileSync(join(bin, 'workshop'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process')
if (process.env.TEST_SECRET) throw Error('secret leaked')
const [flag, project, command, ...args] = process.argv.slice(2)
const state = path.join(path.dirname(project), '.mock-status')
fs.appendFileSync(path.join(path.dirname(project), 'calls'), command + ' ' + args.join(' ') + '\\n')
const status = fs.existsSync(state) ? fs.readFileSync(state, 'utf8') : 'Off'
switch (command) {
  case 'list':
    if (!fs.existsSync(path.join(project, '.workshop/dev.yaml'))) {
      console.error('error: not a project (no workshop files found)')
      process.exit(1)
    }
    if (!fs.existsSync(path.join(project, '.workshop.lock'))) fs.writeFileSync(path.join(project, '.workshop.lock'), path.basename(path.dirname(project)))
    console.log('dev  ' + status + '  -'); break
  case 'launch': case 'start': fs.writeFileSync(state, 'Ready'); break
  case 'stop': fs.writeFileSync(state, 'Stopped'); break
  case 'remove': fs.writeFileSync(state, 'Off'); break
  case 'remount': break
  case 'info': console.log('hostname: dev.project.wp'); break
  case 'exec': console.log(cp.execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], {encoding:'utf8'}).trim()); break
  default: throw Error(command)
}
`, { mode: 0o755 })
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\n[ -z "${TEST_SECRET:-}" ] || exit 8\nif [ "$1" = -G ]; then echo "hostname dev-123.wp"; fi\n', { mode: 0o755 })
  writeFileSync(join(bin, 'nc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const path = (id = env.ORCA_VM_INSTANCE_ID) => join(env.XDG_STATE_HOME, 'orca-workshop', id)
  const invoke = (phase, overrides = {}, payload = {}) => {
    const targetEnv = { ...env, ...overrides }
    return run('sh', ['-c', recipe[phase]], { env: targetEnv, input: phase === 'create' ? undefined : JSON.stringify({ schemaVersion: 1, mode: phase, instanceId: targetEnv.ORCA_VM_INSTANCE_ID, ...payload }) })
  }
  const socket = join(dir, 'daemon.socket')
  env.WORKSHOP_SOCKET = socket
  const server = spawn(process.execPath, ['-e', `
    const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
    const root = process.argv[1], socket = process.argv[2]
    const projects = () => fs.existsSync(root) ? fs.readdirSync(root).flatMap(id => {
      const file = path.join(root,id,'state.json')
      if (!fs.existsSync(file)) return []
      const state = JSON.parse(fs.readFileSync(file))
      const statusFile=path.join(root,id,'.mock-status')
      const removed=!fs.existsSync(path.join(root,id,'checkout')) && fs.existsSync(statusFile) && fs.readFileSync(statusFile,'utf8')==='Off'
      return state.projectLock && !removed ? [{id:state.projectLock,path:path.join(root,id,'checkout')}] : []
    }) : []
    http.createServer((req,res) => {
      let text=''; req.on('data',x=>text+=x); req.on('end',()=>{
        const send = (type,result,change) => res.end(JSON.stringify({type,result,change}))
        if(req.url==='/v1/projects') return send('sync',projects())
        if(req.url.startsWith('/v1/changes/')) {
          const changes=JSON.parse(fs.readFileSync(path.join(root,'changes.json'),'utf8'))
          const change = changes[req.url.split('/')[3]]
          return send('sync',{
            ready: true, status: change.failed ? 'Error' : 'Done',
            err: change.failed ? 'removal failed in backend' : undefined,
            kind: 'remove', 'project-id': change.project
          })
        }
        const id=decodeURIComponent(req.url.split('/')[3]), entry=projects().find(x=>x.id===id)
        if(!entry) {res.statusCode=404;return send('error',{message:'unknown project'})}
        const statusFile=path.join(path.dirname(entry.path),'.mock-status')
        const status=fs.existsSync(statusFile)?fs.readFileSync(statusFile,'utf8'):'Off'
        if(req.method==='GET' && req.url.endsWith('/workshops/dev')) {
          const nameFile=path.join(path.dirname(entry.path),'mock-sdk-name')
          const name=fs.existsSync(nameFile)?fs.readFileSync(nameFile,'utf8'):'orca-storage'
          return send('sync',{sdks:[{name}]})
        }
        if(req.method==='POST') {
          if(fs.existsSync(path.join(path.dirname(entry.path),'block-removal'))) {res.statusCode=409;return send('error',{message:'removal blocked'})}
          if(JSON.parse(text).action!=='remove') {res.statusCode=400;return send('error',{})}
          const changeFile=path.join(root,'changes.json')
          const changes=fs.existsSync(changeFile)?JSON.parse(fs.readFileSync(changeFile,'utf8')):{}
          const change = String(Object.keys(changes).length + 1)
          const failed = fs.existsSync(path.join(path.dirname(entry.path), 'fail-removal-change'))
          changes[change] = { project: id, failed }
          fs.writeFileSync(changeFile,JSON.stringify(changes))
          if (!failed) fs.writeFileSync(statusFile, 'Off')
          return send('async', {}, change)
        }
        send('sync',{workshops:status==='Off'?[]:[{name:'dev',status}]})
      })
    }).listen(socket,()=>process.send('ready'))
  `, join(env.XDG_STATE_HOME, 'orca-workshop'), socket], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => server.kill())
  await new Promise((resolve, reject) => { server.once('message', resolve); server.once('error', reject); server.once('exit', (code) => reject(new Error(`Mock daemon exited before readiness (${code})`))) })
  return { source, env, head, path, invoke }
}

test('generated lifecycle commands contain the reviewed source and schema handshake', () => {
  const source = readFileSync(join(root, 'recipe-src/workspace.mjs'), 'utf8')
  assert.equal(recipe.checkoutMode, 'provisioned-root')
  for (const phase of ['create', 'suspend', 'resume', 'destroy']) {
    assert.ok(recipe[phase].startsWith('exec env -i '))
    assert.ok(recipe[phase].endsWith(`-e '${source.replaceAll("'", "'\\''")}' ${phase}`))
    assert.ok(Buffer.byteLength(recipe[phase]) < 32 * 1024)
  }
})

test('creates independent workspaces, pins commits, reuses one instance and preserves host changes', async (t) => {
  const f = await fixture(t)
  writeFileSync(join(f.source, 'file'), 'host uncommitted\n')
  const first = f.invoke('create')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).connection.projectRoot, '/project')
  assert.equal(JSON.parse(first.stdout).schemaVersion, 2)
  assert.equal(readFileSync(join(f.path(), 'checkout/file'), 'utf8'), 'committed\n')
  assert.equal(checked('git', ['-C', join(f.path(), 'checkout'), 'remote', 'get-url', 'origin']), f.env.ORCA_REPO_URL)
  assert.equal(existsSync(join(f.path(), 'checkout/.git/objects/info/alternates')), false)
  assert.equal(f.invoke('create').status, 0)
  const calls = readFileSync(join(f.path(), 'calls'), 'utf8')
  assert.equal(calls.split('\n').filter((line) => line.startsWith('launch ')).length, 1)
  assert.equal(f.invoke('create', { ORCA_REPO_BRANCH: 'different' }).status, 1)
  const second = f.invoke('create', { ORCA_VM_INSTANCE_ID: 'workspace-b', ORCA_REPO_BRANCH: 'task-b' })
  assert.equal(second.status, 0, second.stderr)
  assert.notEqual(JSON.parse(first.stdout).userData.instanceId, JSON.parse(second.stdout).userData.instanceId)
  assert.equal(checked('git', ['-C', f.source, 'worktree', 'list', '--porcelain']).split('worktree ').length - 1, 1)
  assert.equal(readFileSync(join(f.source, 'file'), 'utf8'), 'host uncommitted\n')
})

test('explains when the selected base predates the Workshop definition', async (t) => {
  const f = await fixture(t)
  checked('git', ['-C', f.source, 'checkout', '-b', 'without-workshop'], { env: f.env })
  checked('git', ['-C', f.source, 'rm', '.workshop/dev.yaml'], { env: f.env })
  checked('git', ['-C', f.source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Base without Workshop definition'], { env: f.env })
  const head = checked('git', ['-C', f.source, 'rev-parse', 'HEAD'], { env: f.env })
  checked('git', ['-C', f.source, 'checkout', 'main'], { env: f.env })

  const result = f.invoke('create', { ORCA_REPO_REF_HEAD: head })
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(head), result.stderr)
  assert.match(result.stderr, /Branch from/)
  assert.match(result.stderr, /no workshop files found/)
  assert.equal(result.stdout, '')
  assert.doesNotMatch(readFileSync(join(f.path(), 'calls'), 'utf8'), /^launch /m)
  assert.equal(f.invoke('destroy').status, 0)
})

test('uses an unpushed local source branch while another branch is checked out', async (t) => {
  const f = await fixture(t)
  checked('git', ['-C', f.source, 'remote', 'add', 'origin', f.env.ORCA_REPO_URL], { env: f.env })
  checked('git', ['-C', f.source, 'checkout', '-b', 'local-only'], { env: f.env })
  writeFileSync(join(f.source, 'file'), 'unpushed branch commit\n')
  checked('git', ['-C', f.source, 'add', 'file'], { env: f.env })
  checked('git', ['-C', f.source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Local-only commit'], { env: f.env })
  const selectedHead = checked('git', ['-C', f.source, 'rev-parse', 'HEAD'], { env: f.env })
  checked('git', ['-C', f.source, 'checkout', 'main'], { env: f.env })
  assert.notEqual(checked('git', ['-C', f.source, 'rev-parse', 'HEAD'], { env: f.env }), selectedHead)
  assert.equal(checked('git', ['-C', f.source, 'for-each-ref', 'refs/remotes/'], { env: f.env }), '')

  const created = f.invoke('create', { ORCA_REPO_REF_HEAD: selectedHead })
  assert.equal(created.status, 0, created.stderr)
  const checkout = join(f.path(), 'checkout')
  assert.equal(checked('git', ['-C', checkout, 'rev-parse', 'HEAD']), selectedHead)
  assert.equal(readFileSync(join(checkout, 'file'), 'utf8'), 'unpushed branch commit\n')
  assert.equal(checked('git', ['-C', checkout, 'branch', '--show-current']), 'task-a')
  assert.equal(readFileSync(join(f.source, 'file'), 'utf8'), 'committed\n')
  assert.equal(f.invoke('destroy').status, 0)
})

test('suspends and resumes; destroy survives checkout deletion and only removes its own Workshop', async (t) => {
  const f = await fixture(t)
  assert.equal(f.invoke('create').status, 0)
  assert.equal(f.invoke('create', { ORCA_VM_INSTANCE_ID: 'workspace-b', ORCA_REPO_BRANCH: 'task-b' }).status, 0)
  assert.equal(f.invoke('suspend').status, 0)
  assert.equal(readFileSync(join(f.path(), '.mock-status'), 'utf8'), 'Stopped')
  const resumed = f.invoke('resume')
  assert.equal(resumed.status, 0, resumed.stderr)
  assert.equal(JSON.parse(resumed.stdout).checkoutMode, 'provisioned-root')
  rmSync(join(f.path(), 'checkout'), { recursive: true })
  const removed = f.invoke('destroy')
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(readFileSync(join(f.path(), '.mock-status'), 'utf8'), 'Off')
  assert.equal(readFileSync(join(f.path('workspace-b'), '.mock-status'), 'utf8'), 'Ready')
  assert.equal(f.invoke('destroy').status, 0)
  assert.notEqual(f.invoke('create').status, 0)
})

test('refuses missing remote identity, stale schema and forged cleanup without launching', async (t) => {
  const f = await fixture(t)
  for (const [overrides, expected] of [
    [{ ORCA_REPO_URL: '' }, /network Git remote/],
    [{ ORCA_RECIPE_RESULT_SCHEMA_VERSION: '1' }, /schema version 2/],
    [{ ORCA_REPO_REF_HEAD: '' }, /Missing pinned source commit/],
    [{ ORCA_REPO_URL: 'https://token@example.invalid/repo' }, /Credential-bearing/]
  ]) {
    const result = f.invoke('create', overrides)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, expected)
    assert.equal(result.stdout, '')
    assert.equal(existsSync(join(f.path(), 'calls')), false)
  }
  assert.equal(f.invoke('create').status, 0)
  const forged = f.invoke('destroy', {}, { instanceId: 'workspace-b' })
  assert.notEqual(forged.status, 0)
  assert.match(forged.stderr, /does not match/)
  writeFileSync(join(f.path(), 'checkout/.workshop.lock'), 'someone-else')
  const replaced = f.invoke('destroy')
  assert.notEqual(replaced.status, 0)
  assert.match(replaced.stderr, /identity changed/)
  assert.equal(readFileSync(join(f.path(), '.mock-status'), 'utf8'), 'Ready')
})

test('preserves checkout data and reports failed provider cleanup until a retry succeeds', async (t) => {
  const f = await fixture(t)
  assert.equal(f.invoke('create').status, 0)
  writeFileSync(join(f.path(), 'checkout/file'), 'uncollected agent changes\n')
  writeFileSync(join(f.path(), 'block-removal'), 'blocked')
  const blocked = f.invoke('destroy')
  assert.notEqual(blocked.status, 0)
  assert.match(blocked.stderr, /removal blocked/)
  assert.equal(JSON.parse(readFileSync(join(f.path(), 'state.json'), 'utf8')).status, 'ready')
  assert.equal(readFileSync(join(f.path(), 'checkout/file'), 'utf8'), 'uncollected agent changes\n')
  rmSync(join(f.path(), 'block-removal'))
  assert.equal(f.invoke('destroy').status, 0)
  assert.equal(readFileSync(join(f.path(), 'checkout/file'), 'utf8'), 'uncollected agent changes\n')
})

test('retries a terminally failed removal change without deleting checkout data', async (t) => {
  const f = await fixture(t)
  assert.equal(f.invoke('create').status, 0)
  const checkoutFile = join(f.path(), 'checkout/file')
  const failure = join(f.path(), 'fail-removal-change')
  writeFileSync(checkoutFile, 'uncollected agent changes\n')
  writeFileSync(failure, '')

  const first = f.invoke('destroy')
  assert.equal(first.status, 1)
  assert.match(first.stderr, /Workshop removal failed: removal failed in backend/)
  rmSync(failure)

  const retry = f.invoke('destroy')
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(readFileSync(checkoutFile, 'utf8'), 'uncollected agent changes\n')
})

test('retires an interrupted preparation without claiming an instance was launched', async (t) => {
  const f = await fixture(t)
  const first = f.invoke('create', { ORCA_REPO_REF_HEAD: '0'.repeat(40) })
  assert.notEqual(first.status, 0)
  assert.equal(existsSync(join(f.path(), 'calls')), false)
  const retry = f.invoke('create', { ORCA_REPO_REF_HEAD: '0'.repeat(40) })
  assert.notEqual(retry.status, 0)
  assert.match(retry.stderr, /Interrupted checkout preparation/)
  assert.equal(f.invoke('destroy').status, 0)
  assert.equal(JSON.parse(readFileSync(join(f.path(), 'state.json'), 'utf8')).status, 'removed')
})

test('rejects a committed Workshop identity before it can reuse the source instance', async (t) => {
  const f = await fixture(t)
  writeFileSync(join(f.source, '.workshop.lock'), 'foreign-project-id\n')
  checked('git', ['-C', f.source, 'add', '.workshop.lock'], { env: f.env })
  checked('git', ['-C', f.source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'tracked identity fixture'], { env: f.env })
  f.env.ORCA_REPO_REF_HEAD = checked('git', ['-C', f.source, 'rev-parse', 'HEAD'], { env: f.env })
  const result = f.invoke('create')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Committed .workshop.lock/)
  assert.equal(existsSync(join(f.path(), 'calls')), false)
  assert.equal(readFileSync(join(f.source, '.workshop.lock'), 'utf8'), 'foreign-project-id\n')
})


test('accepts a Store SDK without requiring an in-project storage directory', async (t) => {
  const f = await fixture(t)
  writeFileSync(join(f.source, '.workshop/dev.yaml'), 'name: dev\nbase: ubuntu@24.04\nsdks:\n  - name: orca-storage\n')
  checked('git', ['-C', f.source, 'add', '-A'], { env: f.env })
  checked('git', ['-C', f.source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Store SDK fixture'], { env: f.env })
  f.env.ORCA_REPO_REF_HEAD = checked('git', ['-C', f.source, 'rev-parse', 'HEAD'], { env: f.env })
  const result = f.invoke('create')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).connection.projectRoot, '/project')
  assert.equal(existsSync(join(f.path(), 'checkout/.workshop/orca-storage')), false)
})


test('rejects the legacy storage SDK name instead of treating its mounts as orca-storage', async (t) => {
  const f = await fixture(t)
  mkdirSync(f.path(), { recursive: true, mode: 0o700 })
  writeFileSync(join(f.path(), 'mock-sdk-name'), 'orca-workshop-storage')
  const result = f.invoke('create')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /requires the orca-storage SDK/)
  assert.equal(result.stdout, '')
  assert.equal(f.invoke('destroy').status, 0)
})
