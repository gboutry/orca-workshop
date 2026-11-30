import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Linux may have GNOME's screen reader at `orca`; never invoke it as the IDE.
const shim = join(homedir(), '.config', 'orca', 'linux-orca-cli-shim', 'orca')
const command = process.env.ORCA_CLI || (process.platform === 'linux' && existsSync(shim) ? shim : 'orca-ide')
const result = spawnSync(command, process.argv.slice(2), { stdio: 'inherit' })
if (result.error) {
  console.error(`Could not run Orca CLI (${command}): ${result.error.message}`)
  process.exitCode = 1
} else {
  process.exitCode = result.status ?? 1
}
