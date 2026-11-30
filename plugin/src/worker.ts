import type { OrcaWorkerApi } from 'orca/worker'
import { WorkshopError, getWorkshops } from './workshop'
import type { Snapshot } from './protocol'

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('workshop.snapshot', async (): Promise<Snapshot> => {
    try {
      const context = await orca.host.call('workspace.readContext')
      if (!context?.workspaceId) {
        return { state: 'no-workspace', message: 'Open a local project or workspace to see its workshops.' }
      }

      const { workspaces, truncated } = await orca.host.call('workspace.list')
      const workspace = workspaces.find((item) => item.id === context.workspaceId)
      if (!workspace) {
        return { state: 'error', message: truncated ? 'The current workspace was not in Orca\'s truncated workspace list.' : 'Orca could not resolve the current workspace.' }
      }
      if (workspace.hostId && workspace.hostId !== 'local') {
        return { state: 'remote-workspace', message: 'Workshop discovery is available for local projects only.' }
      }

      const { projects, truncated: projectsTruncated } = await orca.host.call('project.list')
      const project = projects.find((item) => item.id === workspace.projectId && item.hostId === 'local')
      if (!project && projectsTruncated) {
        return { state: 'error', message: 'The current project was not in Orca\'s truncated project list.' }
      }
      const paths = [project?.path, workspace.path].filter((path): path is string => !!path)
      return await getWorkshops(paths)
    } catch (error) {
      if (error instanceof WorkshopError) {
        return { state: error.kind, message: error.message }
      }
      return { state: 'error', message: error instanceof Error ? error.message : 'Could not load workshops.' }
    }
  })
}
