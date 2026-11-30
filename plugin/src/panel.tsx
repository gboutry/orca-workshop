import {
  atom, Badge, Button, Card, Code, EmptyState, Heading, on, plugin, read,
  Row, set, Stack, Text, type PanelContext
} from 'orca'
import type { Snapshot, Workshop } from './protocol'

const snapshot = atom<Snapshot | null>(null)
const loading = atom(false)
let generation = 0

async function refresh(): Promise<void> {
  const current = ++generation
  set(loading, true)
  try {
    const result = await plugin.request('workshop.snapshot')
    if (current === generation) set(snapshot, result)
  } catch (error) {
    if (current === generation) {
      set(snapshot, { state: 'error', message: error instanceof Error ? error.message : 'Could not load workshops.' })
    }
  } finally {
    if (current === generation) set(loading, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(on('workspace.changed', () => { void refresh() }))
  void refresh()
  ctx.subscriptions.push({ dispose: () => { generation++ } })
}

function WorkshopCard({ workshop }: { workshop: Workshop }) {
  const tone = workshop.status === 'Ready' ? 'success' : workshop.status === 'Waiting' ? 'warning' : 'neutral'
  return (
    <Card title={workshop.name}>
      <Stack gap="xs">
        <Row gap="xs" wrap><Badge tone={tone}>{workshop.status}</Badge>{workshop.base && <Text size="xs">{workshop.base}</Text>}</Row>
        {workshop.hostname && <Text size="xs">Host: <Code>{workshop.hostname}</Code></Text>}
        {workshop.sdks.length > 0 && <Text size="xs">SDKs: {workshop.sdks.map((sdk) => [sdk.name, sdk.version ?? sdk.channel].filter(Boolean).join(' ')).join(', ')}</Text>}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const value = read(snapshot)
  const busy = read(loading)
  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading>Workshops</Heading>
        <Button variant="ghost" size="sm" icon="refresh" disabled={busy} onPress={refresh}>Refresh</Button>
      </Row>
      {!value && <Text muted>{busy ? 'Loading workshops…' : 'Select a workspace.'}</Text>}
      {value && value.state !== 'ready' && <EmptyState title="Workshops unavailable" description={value.message} icon="info" />}
      {value?.state === 'ready' && <Stack gap="sm">
        <Text muted size="xs">{value.project}</Text>
        {value.workshops.length === 0 && <EmptyState title="No workshops" description="No workshop definitions were found for this project." icon="blocks" />}
        {value.workshops.map((workshop) => <WorkshopCard key={workshop.name} workshop={workshop} />)}
        {value.workshops.some((workshop) => workshop.hostname) && <Text muted size="xs">Connecting from this panel is not available yet.</Text>}
      </Stack>}
    </Stack>
  )
}
