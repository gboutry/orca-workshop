import { getWorkshops } from '../plugin/src/workshop.ts'

const project = process.argv[2]
if (!project) {
  console.error('Usage: npm run probe -- /absolute/project/path')
  process.exitCode = 2
} else {
  try {
    const result = await getWorkshops([project])
    console.log(JSON.stringify(result, null, 2))
    if (result.state !== 'ready') process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
