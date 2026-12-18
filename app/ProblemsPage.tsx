import { Alert, Button, EmptyState, ListItem, PageLayout, Spinner, Text, toast } from '@commercelayer/app-elements'
import { useState } from 'react'
import { useLocation } from 'wouter'
import type { CheckResult, Problem } from '../server/orders.ts'
import { useApi, useGet } from './api.ts'

export function ProblemsPage() {
  const call = useApi()
  const [, setLocation] = useLocation()
  const { data: problems, error, mutate } = useGet<Problem[]>('problems')
  const [solving, setSolving] = useState<string>()
  const [checking, setChecking] = useState(false)

  /** One batch per request, so no request makes too many API calls. */
  async function checkNow() {
    setChecking(true)
    try {
      const errors: CheckResult['errors'] = []
      let after: string | null = ''
      do {
        const result: CheckResult = await call(`check?after=${encodeURIComponent(after)}`, 'POST')
        errors.push(...result.errors)
        after = result.next
      } while (after)
      if (errors.length) {
        toast(`${errors.length} shipments could not be checked, try again later. ${errors[0]!.message}`, { type: 'error' })
      } else {
        toast('Every Printful shipment is up to date', { type: 'success' })
      }
    } catch (cause) {
      toast((cause as Error).message, { type: 'error' })
    } finally {
      setChecking(false)
      await mutate()
    }
  }

  async function solve({ shipmentId, shipmentNumber, action }: Problem) {
    setSolving(shipmentId)
    try {
      await call(`problems/${shipmentId}/${action}`, 'POST')
      const remaining = await mutate()
      if (action === 'dismiss') return
      if (remaining?.some((problem) => problem.shipmentId === shipmentId)) {
        toast(`Shipment ${shipmentNumber} was refused again`, { type: 'error' })
      } else {
        toast(`Shipment ${shipmentNumber} is on its way to Printful`, { type: 'success' })
      }
    } catch (cause) {
      toast((cause as Error).message, { type: 'error' })
      await mutate()
    } finally {
      setSolving(undefined)
    }
  }

  return (
    <PageLayout
      title="Problems"
      description="Fix the cause of each problem, then retry. The ones without a button clear when Printful resumes the order. Check now looks for paid shipments and Printful updates that did not arrive."
      navigationButton={{ label: 'Catalog', onClick: () => setLocation('/') }}
    >
      <Button variant="secondary" size="small" disabled={checking || solving != null} onClick={checkNow}>
        {checking ? 'Checking...' : 'Check now'}
      </Button>
      {error ? (
        <Alert status="error">{error.message}</Alert>
      ) : !problems ? (
        <Spinner />
      ) : problems.length === 0 ? (
        <EmptyState title="No problems" description="Every Printful shipment is up to date." />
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
            {problem.action && (
              <Button
                variant="secondary"
                size="small"
                aria-label={`${problem.action === 'retry' ? 'Retry' : 'Dismiss'} shipment ${problem.shipmentNumber}`}
                disabled={solving != null || checking}
                onClick={() => solve(problem)}
              >
                {solving === problem.shipmentId ? 'Wait...' : problem.action === 'retry' ? 'Retry' : 'Dismiss'}
              </Button>
            )}
          </ListItem>
        ))
      )}
    </PageLayout>
  )
}
