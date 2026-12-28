import { useEffect, useState } from 'react'

const TICK_MS = 200

/**
 * Time left, in ms, of a wait the server reported as `ms` when this component mounted; 0 once it
 * is over or when there was none.
 *
 * Counts down locally from that first value: the server sends state when something changes, and
 * nothing need change at the moment the wait ends. Key the component to restart it.
 */
export function useCountdown(ms: number | null): number {
  const [endsAt] = useState(() => (ms === null ? 0 : performance.now() + ms))
  const [left, setLeft] = useState(ms ?? 0)
  useEffect(() => {
    if (endsAt === 0) return
    const timer = setInterval(() => {
      const now = Math.max(0, endsAt - performance.now())
      setLeft(now)
      if (now === 0) clearInterval(timer)
    }, TICK_MS)
    return () => clearInterval(timer)
  }, [endsAt])
  return left
}
