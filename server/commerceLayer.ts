import { Buffer } from 'node:buffer'
import { request } from './request.ts'

export interface Resource {
  id: string
  type: string
  attributes: Record<string, any>
  relationships?: Record<string, { data?: Reference | Reference[] | null }>
}

export interface Reference {
  type: string
  id: string
}

export interface WithRelated {
  resource: Resource
  /** The included resources behind a relationship, empty when there are none. */
  related: (from: Resource, name: string) => Resource[]
}

export interface CommerceLayerCredentials {
  slug: string
  clientId: string
  clientSecret: string
}

export interface TokenClaims {
  organization: { slug: string }
  test: boolean
  exp: number
}

export type CommerceLayer = ReturnType<typeof commerceLayer>

/** Reads the claims without verifying them: call it only on tokens Commerce Layer issued to us or has just validated. */
export function readClaims(token: string): TokenClaims {
  return JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString())
}

export function commerceLayer({ slug, clientId, clientSecret }: CommerceLayerCredentials) {
  const host = `https://${slug}.commercelayer.io`
  let token: string | undefined

  async function getToken(): Promise<string> {
    if (!token || readClaims(token).exp * 1000 < Date.now() + 60_000) {
      const body = { grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }
      const response = await request('https://auth.commercelayer.io/oauth/token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body,
      })
      token = response.access_token as string
    }
    return token
  }

  async function api(path: string, method?: string, data?: unknown): Promise<any> {
    return request(`${host}/api/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${await getToken()}`,
        Accept: 'application/vnd.api+json',
        'Content-Type': 'application/vnd.api+json',
      },
      body: data && { data },
    })
  }

  const link = (resources: Record<string, Reference>) =>
    Object.fromEntries(Object.entries(resources).map(([key, { type, id }]) => [key, { data: { type, id } }]))

  return {
    slug,
    /** Anything that is not explicitly live counts as test. */
    isTest: async () => readClaims(await getToken()).test !== false,

    tokenInfo: (userToken: string) =>
      request(`${host}/oauth/tokeninfo`, { headers: { Authorization: `Bearer ${userToken}` } }),

    fetchOne: async (type: string, id: string): Promise<Resource> =>
      (await api(`${type}/${encodeURIComponent(id)}`)).data,

    async fetchWith(type: string, id: string, include: string): Promise<WithRelated> {
      const { data, included = [] } = await api(`${type}/${encodeURIComponent(id)}?include=${include}`)
      const related = (from: Resource, name: string) =>
        [from.relationships?.[name]?.data ?? []]
          .flat()
          .flatMap((ref) => (included as Resource[]).filter((item) => item.type === ref.type && item.id === ref.id))
      return { resource: data, related }
    },

    /** Fetches every page. */
    async list(type: string, filters: Record<string, string> = {}): Promise<Resource[]> {
      const found: Resource[] = []
      for (let page = 1, pages = 1; page <= pages; page++) {
        const query = new URLSearchParams({ 'page[size]': '25', 'page[number]': String(page) })
        for (const [name, value] of Object.entries(filters)) query.set(`filter[q][${name}]`, value)
        const { data, meta } = await api(`${type}?${query}`)
        found.push(...data)
        pages = meta.page_count
      }
      return found
    },

    create: async (
      type: string,
      attributes: Record<string, unknown>,
      related: Record<string, Reference> = {},
    ): Promise<Resource> => (await api(type, 'POST', { type, attributes, relationships: link(related) })).data,

    update: async (
      { type, id }: Reference,
      attributes: Record<string, unknown>,
      related: Record<string, Reference> = {},
    ): Promise<Resource> =>
      (await api(`${type}/${id}`, 'PATCH', { type, id, attributes, relationships: link(related) })).data,
  }
}
