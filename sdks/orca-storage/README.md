# Orca Storage SDK

`orca-storage` supplies three private persistent mounts:

| Plug | Workshop path |
| --- | --- |
| `orca-config` | `/home/workshop/.config/orca` |
| `orca-managed` | `/home/workshop/.orca` |
| `orca-workspaces` | `/home/workshop/orca/workspaces` |

This is a storage-only SDK. It does not install Orca or a coding agent, run a
server, configure authentication, or manage the Workshop lifecycle. Those
responsibilities belong to the Orca connection, agent SDKs, and workspace
recipe respectively. Mount data can contain pairing grants, agent history and
credentials; do not share or clone these mounts between Workshop instances.

Mounts persist across stop/start and refresh. Workshop removal deletes their
default backing storage. The recipe's host-side source clone is separate from
these mounts and is retained for recovery.

## Build and local validation

`sdkcraft.yaml` is the package source. The SDK contains no executable files or
hooks, targets architecture `all`, and declares no runtime base. SDKcraft uses
Ubuntu 24.04 only as its build environment. See the [SDKcraft definition
reference](https://ubuntu.com/workshop/docs/reference/definition-files/sdkcraft-definition/).

```sh
cd sdks/orca-storage
sdkcraft try --platform universal
```

Add `try-orca-storage` to a **new** disposable Workshop definition to test the
package before upload. Do not refresh an existing Workshop to introduce new
profile mounts without first protecting and migrating its current data.

From the repository root, run the integration test with Workshop, LXD and
SDKcraft installed:

```sh
npm run test:workspace:integration
```

The test builds and imports this `sdkcraft.yaml` with `sdkcraft try` in a
disposable directory, then exercises two Workshops using `try-orca-storage`.
There is no generated `sdk.yaml` alongside the source; runtime metadata is
generated inside the package by SDKcraft.

## Upload and consumption

The package was built locally; it has not been uploaded or released. Upload the
built archive using your SDK Store account:

```sh
sdkcraft pack --platform universal
sdkcraft upload ./orca-storage_all.sdk
```

After you release a revision to a channel, projects can use the Store SDK:

```yaml
sdks:
  - name: orca-storage
  - name: opencode  # Or another coding-agent SDK.
```

The workspace recipe requires the resolved SDK name `orca-storage` and checks
the actual dedicated mounts after launch. Store and `sdkcraft try` installations
are supported without a local SDK directory. The SDK provides persistence; it
is not required for Workshop SSH itself.

Agent selection in Orca's new-workspace recipe composer is a separate Orca
limitation. Create the Workshop-backed workspace first, then choose an installed
agent from its New Agent menu. This SDK neither chooses nor downloads the agent.
