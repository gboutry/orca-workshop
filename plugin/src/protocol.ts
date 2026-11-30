export interface Sdk {
  name: string
  version?: string
  channel?: string
}

export interface Workshop {
  name: string
  status: string
  base?: string
  hostname?: string
  sdks: Sdk[]
}

export type Snapshot =
  | { state: 'ready'; project: string; workshops: Workshop[] }
  | { state: 'no-workspace' | 'remote-workspace' | 'project-not-registered' | 'unavailable' | 'error'; message: string }

declare module 'orca' {
  interface PluginRequests {
    'workshop.snapshot': { output: Snapshot }
  }
}
