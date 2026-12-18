import { service } from '../service.ts'

let handle: ((request: Request) => Promise<Response>) | undefined

// Settings arrive with the first request, as Worker bindings
export default {
  fetch: (request: Request, env: Record<string, string | undefined>) =>
    (handle ??= service((name) => env[name]).fetch)(request),
}
