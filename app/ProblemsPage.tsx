import { Alert, Button, EmptyState, ListItem, PageLayout, Spinner, Text, toast } from '@commercelayer/app-elements'
import { useState } from 'react'
import { useLocation } from 'wouter'
import type { Problem } from '../server/orders.ts'
import { useApi, useGet } from './api.ts'

export function ProblemsPage() {
  const call = useApi()
  const [, setLocation] = useLocation()
  const { data: problems, error, mutate } = useGet<Problem[]>('problems')
  const [retrying, setRetrying] = useState<string>()

  async function retry({ shipmentId, shipmentNumber }: Problem) {
    setRetrying(shipmentId)
    try {
      await call(`problems/${shipmentId}/retry`, 'POST')
      const remaining = await mutate()
      if (remaining?.some((problem) => problem.shipmentId === shipmentId)) {
        toast(`Shipment ${shipmentNumber} was refused again`, { type: 'error' })
      } else {
        toast(`Shipment ${shipmentNumber} is on its way to Printful`, { type: 'success' })
      }
    } catch (cause) {
      toast((cause as Error).message, { type: 'error' })
      await mutate()
    } finally {
      setRetrying(undefined)
    }
  }

  return (
    <PageLayout
      title="Problems"
      description="These shipments are on hold because Printful did not receive them. Fix the cause, then retry."
      navigationButton={{ label: 'Catalog', onClick: () => setLocation('/') }}
    >
      {error ? (
        <Alert status="error">{error.message}</Alert>
      ) : !problems ? (
        <Spinner />
      ) : problems.length === 0 ? (
        <EmptyState title="No problems" description="Every paid Printful shipment was sent." />
      ) : (
        problems.map((problem) => (
          <ListItem key={problem.shipmentId}>
            <div>
              <Text tag="div" weight="semibold">
                Shipment {problem.shipmentNumber}
              </Text>
              <Text tag="div" size="small" variant="info">
                {problem.error}
              </Text>
            </div>
            <Button
              variant="secondary"
              size="small"
              aria-label={`Retry shipment ${problem.shipmentNumber}`}
              disabled={retrying != null}
              onClick={() => retry(problem)}
            >
              {retrying === problem.shipmentId ? 'Retrying...' : 'Retry'}
            </Button>
          </ListItem>
        ))
      )}
    </PageLayout>
  )
}
