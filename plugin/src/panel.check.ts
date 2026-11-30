import { defineCheck } from 'orca/testing'

export default defineCheck({
  workshops: { requests: { 'workshop.snapshot': () => ({ state: 'ready', project: '/home/user/project', workshops: [
    { name: 'dev', status: 'Ready', base: 'ubuntu@24.04', hostname: 'dev.project.wp', sdks: [{ name: 'go', version: '1.27.4' }] },
    { name: 'test', status: 'Off', sdks: [] }
  ] }) } },
  empty: { requests: { 'workshop.snapshot': () => ({ state: 'ready', project: '/home/user/project', workshops: [] }) } },
  unavailable: { requests: { 'workshop.snapshot': () => ({ state: 'unavailable', message: 'Cannot reach workshopd.' }) } }
})
