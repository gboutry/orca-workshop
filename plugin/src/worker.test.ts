import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as main from './worker'

test('asks for a local workspace before looking for workshops', async () => {
  const host = mockHost({ results: { 'workspace.readContext': null } })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('workshop.snapshot')
  assert.equal(result.state, 'no-workspace')
  assert.equal(host.callsOf('workspace.list').length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('does not inspect remote workspace paths on the local host', async () => {
  const host = mockHost({ results: {
    'workspace.readContext': { workspaceId: 'remote', branch: 'main', displayName: 'Remote', terminals: [] },
    'workspace.list': { workspaces: [{ id: 'remote', kind: 'worktree', name: 'Remote', path: '/project', branch: 'main', hostId: 'ssh:remote' }], truncated: false }
  } })
  const worker = await mountWorker(main, { host })
  const result = await worker.request('workshop.snapshot')
  assert.equal(result.state, 'remote-workspace')
  assert.equal(host.callsOf('project.list').length, 0)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('resolves the focused local project through workshopd', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'orca-workshop-worker-'))
  const socket = join(dir, 'workshop.sock')
  const previous = process.env.WORKSHOP_SOCKET
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    const result = req.url === '/v1/projects' ? [{ id: 'abc', path: '/host/repo' }]
      : req.url === '/v1/projects/abc/workshops?state=available' ? { files: [{ name: 'dev' }], workshops: [{ name: 'dev', status: 'Ready' }] }
      : { hostname: 'dev.repo.wp', sdks: [] }
    res.end(JSON.stringify({ type: 'sync', result }))
  })
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
    process.env.WORKSHOP_SOCKET = socket
    const host = mockHost({ results: {
      'workspace.readContext': { workspaceId: 'worktree', branch: 'main', displayName: 'dev', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'worktree', kind: 'worktree', name: 'dev', projectId: 'repo-1', path: '/other/worktree', branch: 'main', hostId: 'local' }], truncated: false },
      'project.list': { projects: [{ id: 'repo-1', name: 'repo', kind: 'git', hostId: 'local', path: '/host/repo' }], truncated: false }
    } })
    const worker = await mountWorker(main, { host })
    const result = await worker.request('workshop.snapshot')
    assert.deepEqual(result, { state: 'ready', project: '/host/repo', workshops: [
      { name: 'dev', status: 'Ready', hostname: 'dev.repo.wp', sdks: [] }
    ] })
    assert.deepEqual(requests, [
      'GET /v1/projects', 'GET /v1/projects/abc/workshops?state=available', 'GET /v1/projects/abc/workshops/dev'
    ])
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (previous === undefined) delete process.env.WORKSHOP_SOCKET
    else process.env.WORKSHOP_SOCKET = previous
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
