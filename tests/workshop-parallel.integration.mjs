import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

function run(program, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('error', reject)
    child.once('close', (code) => resolve({ code, stdout, stderr }))
  })
}

async function checked(program, args, options) {
  const result = await run(program, args, options)
  assert.equal(result.code, 0, `${program} ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

async function concurrent(operations) {
  const results = await Promise.allSettled(operations)
  const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
  if (failures.length) throw new AggregateError(failures, 'Concurrent Workshop operations failed')
  return results.map((result) => result.value)
}

test('separate workshops run concurrent worktrees and remove only their own instance', { timeout: 600_000 }, async () => {
  const cache = join(homedir(), '.cache')
  await mkdir(cache, { recursive: true })
  // /tmp is overmounted in Workshop containers; a home-directory path tests
  // the same absolute Git mount path used by typical host checkouts.
  const root = await mkdtemp(join(cache, 'orca-workshop-integration-'))
  const source = join(root, 'source')
  const workers = ['worker-a', 'worker-b'].map((name) => ({ name, path: join(root, name) }))
  const workshop = (worker, ...args) => checked('workshop', ['--project', worker.path, ...args])
  let keepFixture = false
  let launchAttempted = false
  let failure
  try {
    await mkdir(join(source, '.workshop', 'git-common'), { recursive: true })
    await writeFile(join(source, '.workshop', 'dev.yaml'), 'name: dev\nbase: ubuntu@24.04\nsdks:\n  - name: project-git-common\n')
    await writeFile(join(source, '.workshop', 'git-common', 'sdk.yaml'),
      `name: git-common\nplugs:\n  git-common:\n    interface: mount\n    workshop-target: ${JSON.stringify(join(source, '.git'))}\n    uid: 1000\n    gid: 1000\n`)
    await writeFile(join(source, 'README.md'), 'base\n')
    await checked('git', ['init', '-b', 'main', source])
    await checked('git', ['-C', source, 'add', '.workshop', 'README.md'])
    await checked('git', ['-C', source, '-c', 'user.name=Workshop Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initialize test', '-m', 'Assisted-By: OpenCode (gpt-6.1-terra)'])
    const base = await checked('git', ['-C', source, 'rev-parse', 'HEAD'])
    for (const worker of workers) {
      await checked('git', ['-C', source, 'worktree', 'add', '-b', worker.name, worker.path])
    }

    launchAttempted = true
    const launches = await concurrent(workers.map((worker) => workshop(worker, 'launch', 'dev')))
    assert.equal(launches.length, 2)
    const projectIds = await Promise.all(workers.map(async (worker) => (await readFile(join(worker.path, '.workshop.lock'), 'utf8')).trim()))
    assert.notEqual(projectIds[0], projectIds[1])

    await concurrent(workers.map(async (worker) => {
      await workshop(worker, 'stop', 'dev')
      await workshop(worker, 'remount', 'dev/git-common:git-common', join(source, '.git'))
      await workshop(worker, 'start', 'dev')
      const status = await workshop(worker, 'exec', 'dev', '--', 'git', '-C', '/project', 'status', '--short', '--branch')
      assert.match(status, new RegExp(`^## ${worker.name}`))
      // Git records the host path, not the /project alias; Orca adoption must
      // account for this rather than assume the two checkout roots are equal.
      const worktrees = await workshop(worker, 'exec', 'dev', '--', 'git', '-C', '/project', 'worktree', 'list', '--porcelain')
      assert.ok(worktrees.split('\n').includes(`worktree ${worker.path}`))
    }))

    await concurrent(workers.map(async (worker) => {
      await workshop(worker, 'exec', 'dev', '--', 'sh', '-c', 'printf "%s\\n" "$1" > /project/README.md', '_', worker.name)
      await workshop(worker, 'exec', 'dev', '--', 'git', '-C', '/project', 'add', 'README.md')
      await workshop(worker, 'exec', 'dev', '--', 'git', '-C', '/project', '-c', 'user.name=Workshop Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', `Test ${worker.name}`, '-m', 'Assisted-By: OpenCode (gpt-6.1-terra)')
    }))
    assert.equal(await readFile(join(workers[0].path, 'README.md'), 'utf8'), 'worker-a\n')
    assert.equal(await readFile(join(workers[1].path, 'README.md'), 'utf8'), 'worker-b\n')
    assert.equal(await checked('git', ['-C', source, 'rev-parse', 'main']), base)
    assert.notEqual(await checked('git', ['-C', source, 'rev-parse', 'worker-a']), await checked('git', ['-C', source, 'rev-parse', 'worker-b']))

    await workshop(workers[0], 'remove', 'dev')
    const remaining = await workshop(workers[1], 'list', '--no-headers')
    assert.match(remaining, /^dev\s+Ready\b/)
    assert.match(await workshop(workers[1], 'exec', 'dev', '--', 'git', '-C', '/project', 'status', '--short', '--branch'), /^## worker-b/)
    assert.equal(await checked('git', ['-C', source, 'rev-parse', 'main']), base)
  } catch (error) {
    failure = error
    throw error
  } finally {
    for (const worker of workers) {
      const list = await run('workshop', ['--project', worker.path, 'list', '--no-headers']).catch(() => null)
      const row = list?.code === 0 ? list.stdout.split('\n').map((line) => line.trim().split(/\s+/)).find((fields) => fields[0] === 'dev') : undefined
      if (row && row[1] !== 'Off') {
        const removed = await run('workshop', ['--project', worker.path, 'remove', 'dev']).catch(() => null)
        if (!removed || removed.code !== 0) {
          keepFixture = true
          console.error(`Could not remove test workshop ${worker.path}: ${removed?.stderr ?? 'command failed'}`)
        } else {
          const after = await run('workshop', ['--project', worker.path, 'list', '--no-headers']).catch(() => null)
          const state = after?.code === 0 ? after.stdout.trim().split(/\s+/) : []
          if (state[0] !== 'dev' || state[1] !== 'Off') keepFixture = true
        }
      } else if (!row && launchAttempted) {
        // A missing lock or unavailable daemon cannot prove launch did not create an instance.
        keepFixture = true
      }
    }
    if (keepFixture) {
      const cleanup = new Error(`Test workshop cleanup was not confirmed; preserved ${root}`)
      if (failure) throw new AggregateError([failure, cleanup], 'Workshop test and cleanup failed')
      throw cleanup
    }
    await rm(root, { recursive: true, force: true })
  }
})
