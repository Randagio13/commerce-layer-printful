import { service } from '../../server/service.ts'

const handle = service((name) => process.env[name]).fetch

export default (request: Request): Promise<Response> => handle(request)

export const config = { path: '/api/*' }
