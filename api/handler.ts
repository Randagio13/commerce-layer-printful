import { service } from '../server/service.ts'

const handle = service((name) => process.env[name]).fetch

/** vercel.json rewrites every /api path here and passes it as `route`, since the function may see its own path. */
export default {
  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = url.searchParams.get('route')
    if (route !== null) {
      url.pathname = `/api/${route}`
      url.searchParams.delete('route')
    }
    return handle(request, url)
  },
}
