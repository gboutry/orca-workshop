import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { join, resolve } from 'node:path'
import type { Sdk, Snapshot, Workshop } from './protocol'

export class WorkshopError extends Error {
  constructor(readonly kind: 'unavailable' | 'error', message: string) {
    super(message)
  }
}

type JsonRecord = Record<string, unknown>
type Get = (path: string) => Promise<unknown>

function record(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function parseSdks(value: unknown): Sdk[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): Sdk[] => {
    const sdk = record(item)
    const name = string(sdk?.name)
    if (!name) return []
    const parsed: Sdk = { name }
    const version = string(sdk?.version)
    const channel = string(sdk?.channel)
    if (version) parsed.version = version
    if (channel) parsed.channel = channel
    return [parsed]
  })
}

export function socketPath(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.WORKSHOP_SOCKET, env.WORKSHOP && join(env.WORKSHOP, 'workshop.socket'),
    '/var/snap/workshop/common/workshop/workshop.socket', '/var/lib/workshop/workshop.socket']
    .filter((path): path is string => !!path)
  return candidates.find((path) => existsSync(path)) ?? candidates[0]
}

export function daemonGet(socket: string, path: string): Promise<unknown> {
  return new Promise((resolveResponse, reject) => {
    const req = request({ socketPath: socket, path, method: 'GET', timeout: 5000 }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        data += chunk
        if (data.length > 1024 * 1024) req.destroy(new Error('Workshop response is too large.'))
      })
      res.on('error', reject)
      res.on('end', () => {
        try {
          const envelope = record(JSON.parse(data))
          if (!envelope || envelope.type !== 'sync' || !res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            const message = string(record(envelope?.result)?.message) ?? `Workshop daemon returned HTTP ${res.statusCode ?? 0}.`
            reject(new WorkshopError('error', message))
            return
          }
          resolveResponse(envelope.result)
        } catch (error) {
          reject(error instanceof WorkshopError ? error : new WorkshopError('error', 'Workshop daemon returned invalid JSON.'))
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('Workshop daemon request timed out.')))
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ECONNREFUSED', 'EACCES', 'ECONNRESET'].includes(error.code ?? '')) {
        reject(new WorkshopError('unavailable', 'Cannot reach workshopd. Check that Workshop is installed and running.'))
      } else {
        reject(new WorkshopError('error', error.message))
      }
    })
    req.end()
  })
}

export async function getWorkshops(paths: string[], get: Get = (path) => daemonGet(socketPath(), path)): Promise<Snapshot> {
  const projects = await get('/v1/projects')
  if (!Array.isArray(projects)) throw new WorkshopError('error', 'Workshop returned an invalid project list.')
  const project = paths.map((path) => projects.map(record).find((item) =>
    string(item?.path) && resolve(item!.path as string) === resolve(path)))
    .find((item) => item && string(item.id) && string(item.path))
  if (!project) {
    return { state: 'project-not-registered', message: 'This project is not registered with Workshop. Launch or list its workshops first.' }
  }

  const projectId = string(project.id)!
  const projectPath = string(project.path)!
  const result = record(await get(`/v1/projects/${encodeURIComponent(projectId)}/workshops?state=available`))
  if (!result || (result.workshops !== undefined && !Array.isArray(result.workshops)) || (result.files !== undefined && !Array.isArray(result.files))) {
    throw new WorkshopError('error', 'Workshop returned an invalid workshop list.')
  }
  const workshops = new Map<string, Workshop>()
  for (const file of (result.files ?? []) as unknown[]) {
    const name = string(record(file)?.name)
    if (name) workshops.set(name, { name, status: 'Off', sdks: [] })
  }
  for (const entry of (result.workshops ?? []) as unknown[]) {
    const item = record(entry)
    const name = string(item?.name)
    if (!name) continue
    const workshop: Workshop = { name, status: string(item?.status) ?? 'Unknown', sdks: parseSdks(item?.sdks) }
    const base = string(item?.base)
    if (base) workshop.base = base
    workshops.set(name, workshop)
  }
  // The list endpoint omits hostnames and may omit SDK versions.
  for (const workshop of workshops.values()) {
    if (workshop.status === 'Off') continue
    const detail = record(await get(`/v1/projects/${encodeURIComponent(projectId)}/workshops/${encodeURIComponent(workshop.name)}`))
    if (!detail) throw new WorkshopError('error', `Workshop returned invalid details for ${workshop.name}.`)
    const hostname = string(detail.hostname)
    if (hostname) workshop.hostname = hostname
    if (Array.isArray(detail.sdks)) {
      workshop.sdks = parseSdks(detail.sdks)
    }
  }
  return { state: 'ready', project: projectPath, workshops: [...workshops.values()].sort((a, b) => a.name.localeCompare(b.name)) }
}
