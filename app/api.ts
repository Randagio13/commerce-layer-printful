import { useTokenProvider } from '@commercelayer/app-elements'
import useSWR from 'swr'

export function useApi() {
  const { accessToken } = useTokenProvider().settings
  return async function call<T>(path: string, method = 'GET'): Promise<T> {
    const response = await fetch(`/api/${path}`, { method, headers: { Authorization: `Bearer ${accessToken}` } })
    const body = await response.json().catch(() => ({ message: 'The service is not reachable' }))
    if (!response.ok) throw new Error(body.message)
    return body
  }
}

/** A null path waits: nothing is fetched until it is known. */
export function useGet<T>(path: string | null) {
  const call = useApi()
  return useSWR<T, Error>(path, (key: string) => call<T>(key), {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
    keepPreviousData: true,
  })
}
