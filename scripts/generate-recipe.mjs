import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const create = await readFile(`${root}recipe-src/create.sh`, 'utf8')
const prepare = await readFile(`${root}recipe-src/prepare.sh`, 'utf8')
const marker = '__WORKSHOP_PREPARE_SCRIPT__'
if (create.split(marker).length !== 2 || prepare.includes('\nORCA_WORKSHOP_PREPARE\n')) {
  throw new Error('Recipe template marker is invalid')
}
const script = create.replace(marker, prepare.trimEnd())
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
// Plugin-contributed VM recipes cannot declare passEnv. Limit what reaches
// Workshop, SSH and Git instead of inheriting Orca's credentials.
const command = [
  'exec env -i',
  'HOME="${HOME:?HOME is not set}"',
  'PATH="${PATH:-/usr/local/bin:/usr/bin:/bin:/snap/bin}"',
  'USER="${USER:-}"', 'LOGNAME="${LOGNAME:-}"', 'LANG="${LANG:-C}"',
  'XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-}"', 'XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-}"',
  'XDG_DATA_HOME="${XDG_DATA_HOME:-}"', 'XDG_CACHE_HOME="${XDG_CACHE_HOME:-}"',
  'WORKSHOP_SOCKET="${WORKSHOP_SOCKET:-}"', 'WORKSHOP="${WORKSHOP:-}"',
  'SSH_AUTH_SOCK="${SSH_AUTH_SOCK:-}"', 'ORCA_REPO_PATH="${ORCA_REPO_PATH:?}"',
  'ORCA_WORKSHOP_NAME="${ORCA_WORKSHOP_NAME:-}"',
  '/bin/sh -c', quote(script)
].join(' ')
const recipe = {
  schemaVersion: 1,
  id: 'workshop-persistent',
  name: 'Workshop',
  description: 'Run the workspace in the project’s existing Workshop.',
  create: command,
  destroy: 'none'
}
await writeFile(`${root}plugin/recipes/workshop.json`, `${JSON.stringify(recipe, null, 2)}\n`)

const workspaceScript = await readFile(`${root}recipe-src/workspace.mjs`, 'utf8')
const workspaceEnv = [
  'HOME', 'PATH', 'USER', 'LOGNAME', 'LANG', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
  'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'WORKSHOP_SOCKET', 'WORKSHOP',
  'SSH_AUTH_SOCK', 'ORCA_REPO_PATH', 'ORCA_WORKSHOP_NAME', 'ORCA_VM_INSTANCE_ID',
  'ORCA_REPO_URL', 'ORCA_REPO_BRANCH', 'ORCA_REPO_REF_HEAD', 'ORCA_RECIPE_RESULT_SCHEMA_VERSION'
].map((name) => `${name}="\${${name}:-}"`).join(' ')
const lifecycle = (phase) => `exec env -i ${workspaceEnv} node --input-type=module -e ${quote(workspaceScript)} ${phase}`
const workspaceRecipe = {
  schemaVersion: 1,
  id: 'workshop-workspace',
  name: 'Workshop per workspace',
  description: 'Create a dedicated Workshop and independent checkout for this workspace.',
  checkoutMode: 'provisioned-root',
  create: lifecycle('create'),
  suspend: lifecycle('suspend'),
  resume: lifecycle('resume'),
  destroy: lifecycle('destroy')
}
await writeFile(`${root}plugin/recipes/workshop-workspace.json`, `${JSON.stringify(workspaceRecipe, null, 2)}\n`)
