import type { OrderSide } from '@shared/types'
import { cn } from './theme'

/** What the part that was not filled is doing: still in the book, taken out of it, or never won. */
export type FillRest = 'waiting' | 'cancelled' | 'not won'

const FILLED: Record<OrderSide, string> = { buy: 'bg-primary', sell: 'bg-destructive' }

/**
 * How much of an order (or of one auction step) went through: a stacked bar of the whole order,
 * the filled part green for a buy and red for a sell, the rest grey.
 *
 * The full width is always the whole order, so what the eye compares is the share that was filled,
 * not the size of one order against another. The caller prints the quantities beside it: the bar is
 * never the only place a number can be read.
 */
export function FillBar({
  side,
  qty,
  filled,
  rest = 'waiting',
}: {
  side: OrderSide
  qty: number
  filled: number
  rest?: FillRest
}) {
  const share = qty > 0 ? Math.min(1, Math.max(0, filled / qty)) : 0
  const left = Math.round((qty - filled) * 10) / 10
  const label = `${filled.toLocaleString()} ${rest === 'not won' ? 'won' : 'filled'}${left > 0 ? `, ${left.toLocaleString()} ${rest}` : ''}`
  return (
    <div role="img" aria-label={label} title={label} className="flex h-3 w-full gap-0.5 overflow-hidden rounded">
      {share > 0 && (
        <div
          className={cn('h-full min-w-1 transition-[flex-grow] duration-500 ease-out', FILLED[side])}
          style={{ flexGrow: share, flexBasis: 0 }}
        />
      )}
      {share < 1 && (
        <div
          className={cn(
            'h-full min-w-1 transition-[flex-grow] duration-500 ease-out',
            rest === 'cancelled' ? 'bg-muted-foreground/15' : 'bg-muted-foreground/45',
          )}
          style={{ flexGrow: 1 - share, flexBasis: 0 }}
        />
      )}
    </div>
  )
}
