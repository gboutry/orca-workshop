# Workshop for Orca

The **Workshop per workspace** recipe provisions one Workshop for each Orca
workspace. Agents and subagents added to that workspace share its Workshop and
checkout. A separate, read-only sidebar panel discovers Workshops belonging to
the focused local project.

The recipe uses Orca's existing SSH environment-recipe API and
`checkoutMode: provisioned-root`. It requires no Orca source changes. Explicitly
select it in **Run on → Per-Workspace Environment → Workshop per workspace**.
Orca 1.4.261's `orchestration worker-start` cannot select a recipe when creating
a new workspace; this integration does not make those launches automatic.

## Requirements

- Orca 1.4.261 or later on the local Workshop host.
- Workshop and its LXD backend installed and working.
- Node.js, `flock`, Git, OpenSSH and `nc` (netcat) on the host.
- A committed Git project with a network remote Orca can use as its cross-host
  project identity. Repositories without a remote are rejected before launch.
  Orca's environment checks also require remote reachability and a successful
  dry-run push; read-only access can pause creation even for a review task.
- A committed Workshop definition containing the storage SDK and
  the coding agent SDK. Agent authentication is configured inside each Workshop.
- The Workshop needs `make`, `g++` and Python 3 for Orca's managed SSH runtime.
  Include these through your toolchain SDK; they are not installed by the recipe.

The storage SDK is maintained under `sdks/orca-storage/`; see its README for
building, testing and uploading. Once it is published and released, reference
`orca-storage` in the project's definition. For local package tests, use
`try-orca-storage` after running `sdkcraft try --platform universal` in
`sdks/orca-storage/`:
```yaml
name: dev
base: ubuntu@24.04
sdks:
  - name: try-orca-storage  # Use orca-storage after publishing.
  - name: codex
  # Include a toolchain SDK providing make, g++ and Python 3.
```

The recipe requires the resolved SDK name `orca-storage` and checks its dedicated
mounts after launch. Store and `sdkcraft try` installations are supported; no
in-project SDK directory is needed. These mounts provide persistent Orca state;
Workshop SSH itself does not require an Orca SDK.

Orca's new-workspace agent picker can be disabled for a recipe target whose
agent inventory is unresolved. Create the Workshop-backed workspace first,
then choose an installed agent from its New Agent menu. Workshop installs the
agent SDKs in the definition; the storage SDK and recipe do not download agents.

Ignore `.workshop.lock` in Git. The recipe rejects a committed lock before
launch because copying it would reuse the source project's Workshop identity.
With several definitions, set
`ORCA_WORKSHOP_NAME` in Orca's launch environment to select one. This choice
selects a definition, not an existing Workshop instance.

For a repository-local recipe, use the fields from
`plugin/recipes/workshop-workspace.json` in `orca.yaml`'s `environmentRecipes`,
omitting the artifact's `schemaVersion` field. The plugin contributes the same
recipe without requiring a project-specific `orca.yaml`.

## Install the plugin

Clone this repository. From the clean checkout, run `orca-ide plugin install .`
and review the access Orca asks you to approve. You can also select the checkout
when importing a local folder in Orca. If you've already run `npm ci`, use
the development load command below, which ignores `node_modules`.

## Launch for local work only

On Orca builds that support recipe Git access, set `gitAccess: none` on a
repository-local copy of the provisioned-root recipe in `orca.yaml`.
Give the recipe a distinct ID and name, such as
`workshop-local-only` and **Workshop local work only**, to keep both choices
visible in **Run on**. Select the desired starting branch under **Branch from**.

The checkout still keeps its upstream URL and Orca still checks the local
environment. Skipping the remote checks lets the workspace open without Git
credentials. Authenticate Git inside the Workshop if you later need to push.

## SSH Git origins

Workshop can forward the host SSH agent to an LXD container. Add the plug to
a regular SDK already in the committed Workshop definition. For example, in
regress-stack:

```yaml
  - name: project-regress-stack
    plugs:
      ssh-agent:
        interface: ssh-agent
```

When Orca pauses at **Check environment**, connect the plug from the host.
Set `checkout` to the recipe's provisioned checkout path under
`${XDG_STATE_HOME:-$HOME/.local/state}/orca-workshop/<instance-id>/checkout`.
The instance ID appears in Orca's provisioning log.

```sh
workshop --project "$checkout" connect dev/regress-stack:ssh-agent
```

Workshop reads the host agent socket from the systemd user environment. Inside
the Workshop, Git also needs the upstream server's verified key in its SSH
known-hosts file. For GitHub, use the
[published host keys](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/githubs-ssh-key-fingerprints).
Orca's checks can run outside a login shell. With the host key in the default
known-hosts file, use a repository-local setting to select the forwarded socket
explicitly if the checkout doesn't already have a custom SSH command:

```sh
workshop --project "$checkout" exec -I -w /project dev -- git config --local core.sshCommand \
  'ssh -o IdentityAgent=/var/lib/workshop/run/ssh-agent.sock -o StrictHostKeyChecking=yes'
```

Click **Retry checks**. The agent needs a key with write access to the selected
Git remote for Orca's dry-run push to pass. Any process inside the Workshop can
use the forwarded agent while connected. Prefer an agent restricted to the
identities you intend to share, and disconnect it when you finish with Git:

```sh
workshop --project "$checkout" disconnect dev/regress-stack:ssh-agent
```

### Use a dedicated host agent

The built-in `ssh-agent` interface reads the systemd user session's
`SSH_AUTH_SOCK` and takes no socket override. To use a separate service such as
`ai-ground-ssh-agent.service`, expose its socket through a Workshop Unix
[tunnel](https://ubuntu.com/workshop/docs/explanation/interfaces/tunnel-interface/).
In the Workshop definition, merge these entries into the existing SDK list:

```yaml
sdks:
  - name: system
    slots:
      ai-ground-ssh-agent:
        interface: tunnel
        endpoint: $XDG_RUNTIME_DIR/ai-ground-ssh-agent/agent.sock
  - name: project-regress-stack
    plugs:
      ai-ground-ssh-agent:
        interface: tunnel
        endpoint: /home/workshop/ai-ground-ssh-agent.sock
```

Connect the endpoints for the provisioned checkout. Then select the dedicated
socket in the checkout's Git SSH command and retry the Orca checks. The SSH
host still needs a verified entry in the Workshop's known-hosts file. If the
checkout already has a custom SSH command, incorporate these options into it.

```sh
workshop --project "$checkout" connect dev/regress-stack:ai-ground-ssh-agent dev/system:ai-ground-ssh-agent
workshop --project "$checkout" exec -I -w /project dev -- git config --local core.sshCommand 'ssh -o IdentityAgent=/home/workshop/ai-ground-ssh-agent.sock -o StrictHostKeyChecking=yes'
```

A Workshop-to-host tunnel requires an explicit connection. While connected,
processes running as the Workshop user can use the identities loaded into
the dedicated host agent. Disconnect with
`workshop --project "$checkout" disconnect dev/regress-stack:ai-ground-ssh-agent`.

## Checkout and lifecycle

Each Orca recipe instance gets a private directory under
`${XDG_STATE_HOME:-$HOME/.local/state}/orca-workshop/<instance-id>/`:

- `checkout/` is an independent clone, mounted at Workshop's normal `/project`.
- `state.json` records the pinned commit, requested branch, original remote,
  Workshop name, project ID and any removal change ID.
- `lifecycle.lock` serializes lifecycle commands for that instance.

Creation copies committed history from the local source, without Git hardlinks
or alternates, and checks out Orca's requested branch at its pinned commit.
Uncommitted host changes are not copied. The clone retains the original network
remote URL for project identity; host credentials and agent homes are not copied.
The original checkout and its Git worktree metadata are not mounted.

The pinned source commit can belong to an unpushed local branch, even when a
different branch is checked out in the source repository. The recipe clones
from `ORCA_REPO_PATH`, not from the network URL. The URL is retained as `origin`
for Orca's cross-host project identity. Select the desired source/base ref in
Orca; `ORCA_REPO_BRANCH` names the new workspace's destination branch. Choosing
`origin/main` as the base does not include commits unique to a local feature
branch. Uncommitted changes and stashes are not copied.

In the New workspace composer, the small **Branch from** dropdown beside
**Create From** selects this base. An unpushed local branch remained selectable
with **Run on → Per-Workspace Environment → Workshop per workspace** in the
installed Orca 1.4.261 UI. The real Workshop integration test separately checks
that this branch's local-only commit reaches `/project` without changing the
source checkout.

Workshop launches against the independent clone, so SDK setup hooks, actions,
terminals, Git and the editor all see `/project`. Orca adopts that primary
checkout instead of creating a linked worktree. Retrying a successful create
reconnects to the existing instance without resetting agent changes. An
interrupted checkout preparation must be retired and replaced with a new
workspace; an uncertain launch remains recorded for cleanup.

The storage SDK persists Orca's `.config/orca`, `.orca` and default workspaces
paths. It does not start a separate Orca server; Orca deploys and manages its SSH
runtime. Do not use the standalone `orca-remote-sdk` in this same Workshop.

SSH uses Workshop's certificates and strict host-key verification. A direct
netcat proxy selects Orca's system OpenSSH transport. Existing proxy or jump-host
settings are rejected rather than overwritten. Lifecycle commands receive an
explicit environment allowlist instead of all of Orca's credentials.

Sleep stops the Workshop; wake starts it and returns a fresh connection result.
No lifecycle action implicitly refreshes or rebuilds a Workshop. Refresh
interrupts processes and is outside this recipe's reconnect guarantee.

Removal addresses Workshop's daemon by its durable project ID, checks the
registered path, requests removal of that instance only, and waits for the
specific removal change to finish. It works even after the checkout has been
removed. Cleanup errors remain errors and retain recovery records for retry.

**The recipe never deletes the host clone or recovery records.** Workshop removal
does delete its default mount data, including the managed runtime profile and
agent credentials. Orca may also apply its own checkout deletion policy before
calling the recipe. Collect work before deleting a workspace. Retained host
clones can be reviewed or fetched into the original project before manually
removing their instance directories; only remove them after Workshop removal has
been confirmed. There is no automatic merge or push.

## Discovery panel and legacy recipe

The panel follows the focused **local** project. It only reads the Workshop
daemon; it does not register projects or inspect remote hosts. If the project is
unregistered, run `workshop list` from that project first. Socket discovery uses
`WORKSHOP_SOCKET`, `WORKSHOP`, then the snap and system socket locations.

The older **Workshop** recipe (`workshop-persistent`) remains available for
investigation. It reuses a shared Workshop, creates worktrees from a separate
persistent source clone, and specifies `destroy: none`. It does not implement
the per-workspace lifecycle and does not preserve network project identity.
Do not select it for new isolated workspaces. Existing environments are not
migrated or refreshed when using the new recipe.

## Development and validation

```sh
npm ci
node scripts/orca-cli.mjs plugin types . --json
npm run generate
npm run typecheck
npm test
npm run test:recipe
npm run check
npm run test:workspace:integration
npm run probe -- /absolute/path/to/project
```

`npm run generate` builds the recipe artifacts from `recipe-src/`. Do not edit
generated JSON commands directly. The new lifecycle is in `workspace.mjs`; the
legacy recipe retains its original shell sources. There are no npm runtime
dependencies.

`test:workspace:integration` builds and imports the storage SDK with `sdkcraft try`,
then launches two disposable real Workshops with Codex from an unpushed local
branch while the source checkout remains on another branch. It checks the exact
SSH target and normal `/project` layout, confirms checkout and
source isolation, tests sleep/wake and scoped removal, and removes a checkout
before provider cleanup to exercise teardown ordering. It requires a working
Workshop/LXD installation and SDKcraft. It does not authenticate an agent or
exercise Orca's UI. The older `test:integration` is the shared-Git-metadata feasibility experiment;
it is not the recommended agent architecture.

The plugin's `check` renders its panel fixtures; it does not establish a live
Orca connection. Full acceptance additionally requires creating a workspace
through Orca's Run on picker, checking editor/terminal/Git routing, launching an
agent, sleeping/waking, and removing one workspace while another remains usable.
An authenticated agent turn requires signing in inside its Workshop.

## Live acceptance on Orca 1.4.261 and Workshop 0.9.9

The recipe was exercised through the installed Orca desktop build in an isolated
profile, using disposable Git projects and Workshops:

- Created two separate workspaces through the Run on picker and adopted their
  primary clones at `/project`.
- Confirmed SDK setup-project hooks, ordinary Orca terminals and an authenticated
  Codex CLI agent used that checkout as the `workshop` user.
- Saved a file through Orca's editor and read the same bytes from the host clone.
  Agent-created files were absent from the source and the other workspace.
- Suspended a Workshop through Orca, reopened it through the sidebar, and ran a
  fresh terminal command after wake.
- Removed one workspace through Orca and confirmed the other Workshop remained
  usable. Removed the remaining disposable environments after validation.

The native run also exposed Orca limitations: `worktree activate --environment`
refused a sleeping recipe environment with `runtime_environment_asleep`, despite
the CLI help advertising wake support. Sidebar wake succeeded, but one existing
pane retained a "VM is waking up" terminal error; a fresh terminal worked.
Seamless restoration of agent sessions across stop/start is not established.

Static `vm recipe doctor` passed. Its `--provision` mode failed before launch
with `Missing pinned source commit`: this Orca version does not supply the
provisioned-root source context there. Use the live integration test and actual
workspace creation to validate this recipe; do not weaken commit pinning to make
the doctor pass. Native chat agents and restoration of running agent sessions
across Workshop refresh remain unverified. The live UI tests used repository-local
scripts containing the exact generated recipe commands; plugin contribution validation and panel checks ran
separately.

Load with `node scripts/orca-cli.mjs plugin dev load . --json` and review the
approval request. The plugin requests `workspace:read` and runs trusted Node code
with your operating-system access; the contributed recipe runs lifecycle commands
on the host. Unload with `plugin dev unload . --json`.

On Linux, `orca` can be GNOME's screen reader. The helper selects Orca IDE's
running CLI shim or `orca-ide`; `ORCA_CLI` overrides it. The probe requires Node
22.7 or later for TypeScript transformation.

## Refresh recovery and storage requirement

Live comparison on Orca 1.4.261 and Workshop 0.9.9 used disposable workspaces
with Codex and a toolchain SDK. The no-storage variant bypassed the recipe's
SDK/storage preflight; no standalone Orca service was installed. Changing a toolchain setup hook forced a real
Workshop rebuild in each case; an ordinary home-directory marker disappeared
and a new build marker appeared in both.

| Check | Without `orca-storage` | With `orca-storage` |
| --- | --- | --- |
| Create an Orca workspace and execute a terminal command | Passed | Passed |
| Preserve files under `/project` across refresh | Passed | Passed |
| Reconnect using the saved Orca pairing after refresh | Failed: `orcad_server_replaced` | Passed without re-pairing |
| Run a fresh Orca terminal after refresh | Failed: runtime unavailable | Passed in the original workspace |

Without the SDK, an authenticated Codex turn succeeded before refresh and its
login survived refresh through the Codex SDK's own mount. Orca then displayed
“This host runs a different Orca server”; an explicit reconnect also failed.
SSH access and agent authentication did not restore Orca's saved connection.

With the SDK, the `.orca` profile marker, saved pairing revision and paired
device ID survived, and the original workspace remained accessible. A new
runtime process incarnation after rebuilding is expected and does not require
a new pairing when its persistent identity and grants remain intact.

Keep the storage requirement for this recipe. Its mounts preserve Orca state;
the SDK does not install Orca or enable SSH. This comparison establishes recovery
with the current mount set, not the minimum set of directories that must persist.
It does not establish restoration of an interrupted agent turn. Both disposable
Workshops were removed after validation; the pre-existing Workshops were retained.
