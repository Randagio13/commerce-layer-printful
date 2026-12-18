import {
  A,
  Badge,
  Button,
  EmptyState,
  ListItem,
  PageLayout,
  SkeletonTemplate,
  Text,
  toast,
  useAppLinking,
  useConfirmDialog,
} from '@commercelayer/app-elements'
import { useState } from 'react'
import { useLocation } from 'wouter'
import type { CheckResult, Problem } from '../server/orders.ts'
import { useApi, useGet } from './api.ts'

/** What each problem waits for, so a row says it without the page description. */
const problemBadge = {
  retry: { label: 'Needs a fix', variant: 'warning' },
  dismiss: { label: 'Cancel refused', variant: 'danger' },
  // Held: the error says what to do, here or in Printful
  held: { label: 'On hold', variant: 'secondary' },
} as const

const PRINTFUL_DASHBOARD = 'https://www.printful.com/dashboard'

const placeholders: Problem[] = [1, 2].map((id) => ({
  shipmentId: `placeholder-${id}`,
  shipmentNumber: '0000000/S/001',
  error: 'Loading the problem of this shipment',
  action: null,
}))

export function ProblemsPage() {
  const call = useApi()
  const [, setLocation] = useLocation()
  const { navigateTo } = useAppLinking()
  const { data: problems, error, mutate, isValidating } = useGet<Problem[]>('problems')
  const [solving, setSolving] = useState<string>()
  const [checking, setChecking] = useState(false)
  const [toDismiss, setToDismiss] = useState<Problem>()
  const { show: confirmDismiss, ConfirmDialog } = useConfirmDialog()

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
        const which = errors.map(({ shipmentId }) => shipmentId).join(', ')
        const count = errors.length === 1 ? '1 shipment' : `${errors.length} shipments`
        toast(`${count} could not be checked (${which}). Try again in a few minutes.`, { type: 'error' })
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
      if (action === 'dismiss') {
        toast(`Shipment ${shipmentNumber} closed`, { type: 'success' })
      } else if (remaining?.some((problem) => problem.shipmentId === shipmentId)) {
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
      description="Shipments that Printful stopped or refused. Fix the cause, then retry."
      navigationButton={{ label: 'Catalog', onClick: () => setLocation('/') }}
      toolbar={{
        buttons: [
          {
            label: 'Open Printful',
            variant: 'secondary',
            size: 'small',
            onClick: () => window.open(PRINTFUL_DASHBOARD, '_blank', 'noopener'),
          },
          {
            // Webhooks keep shipments in sync; this catches up on what they missed
            label: checking ? 'Checking…' : 'Check now',
            variant: 'secondary',
            size: 'small',
            disabled: checking || solving != null,
            onClick: checkNow,
          },
        ],
      }}
    >
      {error ? (
        <EmptyState
          title="Problems could not be loaded"
          description={error.message}
          action={
            <Button disabled={isValidating} onClick={() => mutate()}>
              Try again
            </Button>
          }
        />
      ) : problems?.length === 0 ? (
        <EmptyState title="No problems" description="Every Printful shipment is up to date." />
      ) : (
        <SkeletonTemplate isLoading={!problems}>
          {(problems ?? placeholders).map((problem) => {
            const badge = problemBadge[problem.action ?? 'held']
            const shipmentLink = problems && navigateTo({ app: 'shipments', resourceId: problem.shipmentId })
            return (
              <ListItem key={problem.shipmentId}>
                <div>
                  <Text tag="div" weight="semibold">
                    {shipmentLink ? (
                      <A href={shipmentLink.href} onClick={shipmentLink.onClick}>
                        Shipment {problem.shipmentNumber}
                      </A>
                    ) : (
                      `Shipment ${problem.shipmentNumber}`
                    )}{' '}
                    <Badge variant={badge.variant}>{badge.label}</Badge>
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
                    onClick={() => {
                      if (problem.action === 'retry') return solve(problem)
                      setToDismiss(problem)
                      confirmDismiss()
                    }}
                  >
                    {solving === problem.shipmentId
                      ? problem.action === 'retry'
                        ? 'Retrying…'
                        : 'Closing…'
                      : problem.action === 'retry'
                        ? 'Retry'
                        : 'Dismiss'}
                  </Button>
                )}
              </ListItem>
            )
          })}
        </SkeletonTemplate>
      )}
      {toDismiss && (
        <ConfirmDialog
          icon="warning"
          title={`Close the problem of shipment ${toDismiss.shipmentNumber}?`}
          description="Printful refused to cancel this order, so it may still be produced and charged. Close the problem only once you have settled it with Printful."
          confirm={{ label: 'Close problem', variant: 'danger', onClick: () => solve(toDismiss) }}
        />
      )}
    </PageLayout>
  )
}
