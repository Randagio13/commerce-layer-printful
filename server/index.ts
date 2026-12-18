import { createServer } from 'node:http'
import { service } from './service.ts'

const port = Number(process.env.PORT ?? 4010)
createServer(service((name) => process.env[name]).node).listen(port, () => console.log(`API on http://localhost:${port}`))
