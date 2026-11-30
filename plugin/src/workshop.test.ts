import { assert, test } from 'orca/testing'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { daemonGet, getWorkshops, WorkshopError } from './workshop'

test('combines definitions, live status, hostname and SDK details', async () => {
  const calls: string[] = []
  const result = await getWorkshops(['/host/repo', '/host/repo/worktree'], async (path) => {
    calls.push(path)
    if (path === '/v1/projects') return [{ id: 'abc', path: '/host/repo' }]
    if (path === '/v1/projects/abc/workshops?state=available') return {
      files: [{ name: 'dev' }, { name: 'test' }],
      workshops: [{ name: 'dev', status: 'Ready', base: 'ubuntu@24.04', sdks: [{ name: 'go' }] }]
    }
    if (path === '/v1/projects/abc/workshops/dev') return {
      hostname: 'dev.repo.wp', sdks: [{ name: 'go', version: '1.27.4', channel: '1.27/stable' }]
    }
    throw new Error(`Unexpected request: ${path}`)
  })
  assert.deepEqual(result, { state: 'ready', project: '/host/repo', workshops: [
    { name: 'dev', status: 'Ready', base: 'ubuntu@24.04', hostname: 'dev.repo.wp', sdks: [{ name: 'go', version: '1.27.4', channel: '1.27/stable' }] },
    { name: 'test', status: 'Off', sdks: [] }
  ] })
  assert.deepEqual(calls, ['/v1/projects', '/v1/projects/abc/workshops?state=available', '/v1/projects/abc/workshops/dev'])
})

test('does not register a project when no path matches', async () => {
  const calls: string[] = []
  const result = await getWorkshops(['/host/unknown'], async (path) => { calls.push(path); return [{ id: 'abc', path: '/host/repo' }] })
  assert.equal(result.state, 'project-not-registered')
  assert.deepEqual(calls, ['/v1/projects'])
})

test('omits missing optional fields so the worker response is JSON-safe', async () => {
  const result = await getWorkshops(['/host/repo'], async (path) => {
    if (path === '/v1/projects') return [{ id: 'abc', path: '/host/repo' }]
    if (path === '/v1/projects/abc/workshops?state=available') return {
      workshops: [{ name: 'dev', status: 'Ready', sdks: [{ name: 'system' }] }]
    }
    if (path === '/v1/projects/abc/workshops/dev') return { sdks: [{ name: 'system' }] }
    throw new Error(`Unexpected request: ${path}`)
  })
  assert.deepEqual(result, {
    state: 'ready', project: '/host/repo', workshops: [{ name: 'dev', status: 'Ready', sdks: [{ name: 'system' }] }]
  })
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
})

test('reads daemon envelopes over a Unix socket and reports errors', async () => {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), 'orca-workshop-test-'))
  const socket = join(dir, 'workshop.sock')
  const server = createServer((req, res) => {
    assert.equal(req.method, 'GET')
    if (req.url === '/broken') { res.writeHead(500); res.end(JSON.stringify({ type: 'error', result: { message: 'test failure' } })); return }
    res.end(JSON.stringify({ type: 'sync', result: [{ id: 'abc', path: '/repo' }] }))
  })
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
    assert.deepEqual(await daemonGet(socket, '/v1/projects'), [{ id: 'abc', path: '/repo' }])
    await assert.rejects(daemonGet(socket, '/broken'), (error: unknown) => error instanceof WorkshopError && error.kind === 'error' && error.message === 'test failure')
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
  await assert.rejects(daemonGet(socket, '/v1/projects'), (error: unknown) => error instanceof WorkshopError && error.kind === 'unavailable')
})
