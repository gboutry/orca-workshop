import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve(import.meta.dirname, '..')
const recipe = JSON.parse(readFileSync(join(root, 'plugin/recipes/workshop.json'), 'utf8'))

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.error) throw result.error
  return result
}

function checked(command, args, options) {
  const result = run(command, args, options)
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

test('generated recipe uses the reviewed scripts and never destroys the workshop', () => {
  const template = readFileSync(join(root, 'recipe-src/create.sh'), 'utf8')
  const prepare = readFileSync(join(root, 'recipe-src/prepare.sh'), 'utf8').trimEnd()
  const script = template.replace('__WORKSHOP_PREPARE_SCRIPT__', prepare)
  const quoted = `'${script.replaceAll("'", "'\\''")}'`
  assert.ok(recipe.create.startsWith('exec env -i '))
  assert.ok(recipe.create.endsWith(`/bin/sh -c ${quoted}`))
  assert.equal(recipe.destroy, 'none')
})

test('selects one ready workshop and rejects ambiguity without emitting a connection', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'orca-recipe-test-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'workshop'), `#!/bin/sh
[ -z "\${TEST_SECRET:-}" ] || { echo 'secret leaked' >&2; exit 8; }
case "$3" in
  list) cat "$HOME/mock-list" ;;
  info) printf 'hostname: %s\\n' "$(cat "$HOME/mock-host")" ;;
  exec) cat >/dev/null ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 })
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\n[ -z "${TEST_SECRET:-}" ] || exit 8\nif [ "$1" = -G ]; then cat "$HOME/mock-ssh-config"; else printf "%s\\n" "$*" >> "$HOME/ssh-args"; fi\n', { mode: 0o755 })
    writeFileSync(join(bin, 'nc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    writeFileSync(join(dir, 'mock-list'), 'dev  Ready  -\n')
    writeFileSync(join(dir, 'mock-host'), 'dev.project.wp\n')
    writeFileSync(join(dir, 'mock-ssh-config'), 'hostname dev-123.wp\n')
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, XDG_RUNTIME_DIR: dir, ORCA_REPO_PATH: dir, TEST_SECRET: 'must-not-reach-children' }
    delete env.ORCA_WORKSHOP_NAME
    const good = run('sh', ['-c', recipe.create], { env })
    assert.equal(good.status, 0, good.stderr)
    const result = JSON.parse(good.stdout)
    assert.equal(result.connection.type, 'ssh')
    assert.equal(result.connection.target.host, 'dev-123.wp')
    assert.equal(result.connection.target.proxyCommand, `${bin}/nc %h %p`)
    const sshArgs = readFileSync(join(dir, 'ssh-args'), 'utf8')
    assert.match(sshArgs, /ProxyCommand=.*nc %h %p/)
    assert.match(sshArgs, /StrictHostKeyChecking=yes/)
    assert.equal(result.connection.projectRoot, '/home/workshop/orca/workspaces/.workshop-source/repo')

    writeFileSync(join(dir, 'mock-list'), 'dev  Ready  -\ntest  Ready  -\n')
    const ambiguous = run('sh', ['-c', recipe.create], { env })
    assert.notEqual(ambiguous.status, 0)
    assert.equal(ambiguous.stdout, '')
    assert.match(ambiguous.stderr, /Expected one workshop/)

    const selected = run('sh', ['-c', recipe.create], { env: { ...env, ORCA_WORKSHOP_NAME: 'test' } })
    assert.equal(selected.status, 0, selected.stderr)
    assert.equal(JSON.parse(selected.stdout).connection.target.label, 'Workshop test')

    writeFileSync(join(dir, 'mock-list'), 'dev  Ready  -\n')
    writeFileSync(join(dir, 'mock-host'), '-invalid.wp\n')
    const invalidHost = run('sh', ['-c', recipe.create], { env })
    assert.notEqual(invalidHost.status, 0)
    assert.equal(invalidHost.stdout, '')
    assert.match(invalidHost.stderr, /invalid hostname/)

    writeFileSync(join(dir, 'mock-host'), 'dev.project.wp\n')
    writeFileSync(join(dir, 'mock-ssh-config'), 'hostname dev-123.wp\nproxyjump user@bastion\n')
    const configuredProxy = run('sh', ['-c', recipe.create], { env })
    assert.notEqual(configuredProxy.status, 0)
    assert.equal(configuredProxy.stdout, '')
    assert.match(configuredProxy.stderr, /refusing to override/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses unmounted storage and unowned source directories', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'orca-recipe-test-'))
  try {
    const project = join(dir, 'project')
    const home = join(dir, 'home')
    const bin = join(dir, 'bin')
    mkdirSync(project)
    mkdirSync(join(home, '.config/orca'), { recursive: true })
    mkdirSync(join(home, '.orca'), { recursive: true })
    mkdirSync(join(home, 'orca/workspaces'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(bin, 'findmnt'), '#!/bin/sh\nif [ "${MOCK_UNMOUNTED:-}" = 1 ]; then echo /; else while [ "$1" != "-T" ]; do shift; done; printf "%s\\n" "$2"; fi\n', { mode: 0o755 })
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\n[ "${MOCK_SERVER_ACTIVE:-}" = 1 ] && exit 0\nexit 3\n', { mode: 0o755 })
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    checked('git', ['init', '-b', 'main', project], { env })
    checked('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial'], { env })
    const unmounted = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env: { ...env, MOCK_UNMOUNTED: '1' } })
    assert.notEqual(unmounted.status, 0)
    assert.match(unmounted.stderr, /Not a dedicated persistent mount/)

    const source = join(home, 'orca/workspaces/.workshop-source')
    const active = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env: { ...env, MOCK_SERVER_ACTIVE: '1' } })
    assert.notEqual(active.status, 0)
    assert.match(active.stderr, /orca-remote server is active/)
    assert.equal(existsSync(source), false)
    mkdirSync(source)
    writeFileSync(join(source, 'user-file'), 'keep')
    const unowned = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(unowned.status, 0)
    assert.match(unowned.stderr, /not owned by this recipe/)
    assert.equal(readFileSync(join(source, 'user-file'), 'utf8'), 'keep')

    rmSync(source, { recursive: true })
    const other = join(dir, 'other')
    mkdirSync(other)
    writeFileSync(join(other, 'user-file'), 'keep')
    symlinkSync(other, source)
    const symlink = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(symlink.status, 0)
    assert.match(symlink.stderr, /must not be a symlink/)
    assert.equal(readFileSync(join(other, 'user-file'), 'utf8'), 'keep')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refuses a Workshop whose SSH-managed Orca profile is not persisted', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'orca-recipe-test-'))
  try {
    const project = join(dir, 'project')
    const home = join(dir, 'home')
    const bin = join(dir, 'bin')
    mkdirSync(project)
    mkdirSync(join(home, '.config/orca'), { recursive: true })
    mkdirSync(join(home, '.orca'), { recursive: true })
    mkdirSync(join(home, 'orca/workspaces'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(bin, 'findmnt'), '#!/bin/sh\nwhile [ "$1" != "-T" ]; do shift; done\nif [ "$2" = "$HOME/.orca" ]; then echo /; else printf "%s\\n" "$2"; fi\n', { mode: 0o755 })
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    checked('git', ['init', '-b', 'main', project], { env })
    checked('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'initial'], { env })
    const result = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Not a dedicated persistent mount: .*\/\.orca/)
    assert.equal(existsSync(join(home, 'orca/workspaces/.workshop-source')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('uses a separate persistent clone and refuses an unexpected source', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'orca-recipe-test-'))
  try {
    const project = join(dir, 'project')
    const home = join(dir, 'home')
    const bin = join(dir, 'bin')
    mkdirSync(project)
    mkdirSync(join(home, '.config/orca'), { recursive: true })
    mkdirSync(join(home, '.orca'), { recursive: true })
    mkdirSync(join(home, 'orca/workspaces'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(bin, 'findmnt'), '#!/bin/sh\nwhile [ "$1" != "-T" ]; do shift; done\nprintf "%s\\n" "$2"\n', { mode: 0o755 })
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
    checked('git', ['init', '-b', 'main', project], { env })
    writeFileSync(join(project, 'file'), 'first')
    checked('git', ['-C', project, 'add', 'file'], { env })
    checked('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial'], { env })
    checked('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    const clone = join(home, 'orca/workspaces/.workshop-source/repo')
    assert.equal(checked('git', ['-C', clone, 'remote', 'get-url', 'workshop-source'], { env }), project)
    assert.equal(checked('git', ['-C', clone, 'remote', 'get-url', '--push', 'workshop-source'], { env }), '/dev/null')
    assert.notEqual(run('git', ['-C', clone, 'remote', 'get-url', 'origin'], { env }).status, 0)
    assert.notEqual(run('git', ['-C', clone, 'push', 'workshop-source', 'HEAD:refs/heads/unwanted'], { env }).status, 0)
    assert.notEqual(run('git', ['-C', project, 'show-ref', '--verify', 'refs/heads/unwanted'], { env }).status, 0)
    const worktree = join(home, 'orca/workspaces/task')
    checked('git', ['-C', clone, 'worktree', 'add', '-b', 'task', worktree], { env })
    assert.equal(checked('git', ['-C', project, 'worktree', 'list', '--porcelain'], { env }).split('worktree ').length - 1, 1)
    writeFileSync(join(worktree, 'uncommitted'), 'keep')
    writeFileSync(join(project, 'file'), 'second')
    checked('git', ['-C', project, 'add', 'file'], { env })
    checked('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'update'], { env })
    checked('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.equal(checked('git', ['-C', clone, 'rev-parse', 'HEAD'], { env }), checked('git', ['-C', project, 'rev-parse', 'HEAD'], { env }))
    assert.equal(readFileSync(join(worktree, 'uncommitted'), 'utf8'), 'keep')

    writeFileSync(join(clone, 'file'), 'local changes')
    const dirty = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(dirty.status, 0)
    assert.match(dirty.stderr, /has local changes/)
    assert.equal(readFileSync(join(clone, 'file'), 'utf8'), 'local changes')
    writeFileSync(join(clone, 'file'), 'second')

    writeFileSync(join(clone, 'file'), 'private commit')
    checked('git', ['-C', clone, 'add', 'file'], { env })
    checked('git', ['-C', clone, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'private'], { env })
    const privateHead = checked('git', ['-C', clone, 'rev-parse', 'HEAD'], { env })
    writeFileSync(join(project, 'file'), 'host commit')
    checked('git', ['-C', project, 'add', 'file'], { env })
    checked('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'host'], { env })
    const diverged = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(diverged.status, 0)
    assert.match(diverged.stderr, /diverged/)
    assert.equal(checked('git', ['-C', clone, 'rev-parse', 'HEAD'], { env }), privateHead)
    assert.equal(readFileSync(join(worktree, 'uncommitted'), 'utf8'), 'keep')

    checked('git', ['-C', clone, 'remote', 'set-url', 'workshop-source', '/unexpected'], { env })
    const refused = run('sh', [join(root, 'recipe-src/prepare.sh'), project], { env })
    assert.notEqual(refused.status, 0)
    assert.match(refused.stderr, /different source/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
