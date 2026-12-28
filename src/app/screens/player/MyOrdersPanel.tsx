import { ChevronDown, ListChecks, X } from 'lucide-react'
import { useState } from 'react'
import type { MyOrder } from '@shared/types'
import { FillBar } from '../../components/game/FillBar'
import { cn } from '../../components/game/theme'
import { useGame } from '../../net/GameContext'

const r1 = (n: number) => Math.round(n * 10) / 10

const OPEN_KEY = 'capgame:orders-panel'

function loadOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== 'closed'
  } catch {
    return true
  }
}

/**
 * Every order this company placed this round and how much of it went through.
 *
 * The book shows the best few orders of each side and the trades feed scrolls, so an order that
 * was overtaken, filled or partly filled used to vanish from the screen. Here it stays: open ones
 * first, each with its own cancel button (the only way to cancel one the book no longer shows).
 */
export function MyOrdersPanel({ orders, onCancel }: { orders: MyOrder[]; onCancel: (id: string) => void }) {
  // The training points at this panel, so there it is open whatever the student chose in the game.
  const { practice } = useGame()
  const [shown, setShown] = useState(() => practice || loadOpen())
  const open = orders.filter((o) => o.status === 'open')
  const closed = orders.filter((o) => o.status !== 'open')

  const toggle = () => {
    const next = !shown
    setShown(next)
    if (practice) return
    try {
      localStorage.setItem(OPEN_KEY, next ? 'open' : 'closed')
    } catch {
      /* private mode: the choice lasts until the page is reloaded */
    }
  }

  return (
    <section data-tour="my-orders" className="rounded-xl border border-border bg-card p-4 flex flex-col gap-3">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={shown}
        className="group flex items-center justify-between gap-2 text-left"
      >
        <h2 className="flex items-center gap-2 text-xs text-muted-foreground font-mono uppercase tracking-wider">
          <ListChecks size={12} className="text-market" />
          Your orders
          <span className="text-foreground font-bold">{open.length} open</span>
        </h2>
        <span className="flex items-center gap-1 text-[11px] font-mono text-muted-foreground group-hover:text-foreground transition-colors">
          {shown ? 'Hide' : 'Show'}
          <ChevronDown size={14} className={cn('transition-transform', shown && 'rotate-180')} />
        </span>
      </button>

      {shown &&
        (orders.length === 0 ? (
          <p className="text-xs text-muted-foreground/60 font-mono text-center py-2">
            no orders yet this round
          </p>
        ) : (
          <ul className="flex flex-col gap-3 max-h-[38vh] overflow-y-auto pr-1">
            {[...open, ...closed].map((o) => (
              <OrderFill key={o.id} order={o} onCancel={onCancel} />
            ))}
          </ul>
        ))}
    </section>
  )
}

function OrderFill({ order, onCancel }: { order: MyOrder; onCancel: (id: string) => void }) {
  const filled = r1(order.qty - order.remaining)
  const isOpen = order.status === 'open'
  const rest = order.status === 'cancelled' ? 'cancelled' : 'waiting'
  return (
    <li className={cn('flex flex-col gap-1.5 font-mono text-xs', !isOpen && 'opacity-75')}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-foreground">
          <strong className={order.side === 'buy' ? 'text-primary' : 'text-destructive'}>
            {order.side === 'buy' ? 'BUY' : 'SELL'}
          </strong>{' '}
          {order.qty.toLocaleString()} <span className="text-muted-foreground">cr @</span> {order.price}
        </span>
        {isOpen && (
          <button
            type="button"
            onClick={() => onCancel(order.id)}
            title="Cancel what is still waiting"
            aria-label={`Cancel ${order.side} order, ${order.remaining} credits at ${order.price}`}
            className="rounded p-1 -m-1 text-muted-foreground hover:text-destructive transition-colors"
          >
            <X size={14} />
          </button>
        )}
      </div>
      <FillBar side={order.side} qty={order.qty} filled={filled} rest={rest} />
      <span className="text-[11px] text-muted-foreground">
        <span className="text-foreground">{filled.toLocaleString()} filled</span>
        {order.remaining > 0 && ` · ${order.remaining.toLocaleString()} ${rest}`}
      </span>
    </li>
  )
}
