import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

test('renders workshops and refreshes the snapshot', async () => {
  let count = 0
  const host = mockHost({ requests: { 'workshop.snapshot': () => {
    count++
    return { state: 'ready', project: '/home/user/project', workshops: [
      { name: 'dev', status: 'Ready', base: 'ubuntu@24.04', hostname: 'dev.project.wp', sdks: [{ name: 'go', version: '1.27.4' }] },
      { name: 'test', status: 'Off', sdks: [] }
    ] }
  } } })
  const view = await mount(panel, { host })
  assert.ok(JSON.stringify(view.tree()).includes('"title":"dev"'))
  assert.ok(view.find({ text: 'Ready' }))
  assert.ok(view.find({ text: 'dev.project.wp' }))
  assert.ok(JSON.stringify(view.tree()).includes('"title":"test"'))
  assert.ok(view.find({ text: 'Off' }))
  assert.ok(view.find({ text: 'Connecting from this panel is not available yet.' }))
  const previous = count
  await view.press({ text: 'Refresh' })
  assert.ok(count > previous)
  const afterButton = count
  await view.emit('workspace.changed', { context: null })
  assert.ok(count > afterButton)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('explains when the daemon is unavailable', async () => {
  const host = mockHost({ requests: { 'workshop.snapshot': () => ({ state: 'unavailable', message: 'Cannot reach workshopd.' }) } })
  const view = await mount(panel, { host })
  assert.ok(JSON.stringify(view.tree()).includes('Cannot reach workshopd.'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
