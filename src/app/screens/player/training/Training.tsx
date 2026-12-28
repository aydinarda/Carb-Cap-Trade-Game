import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { PlayerSnapshot } from '@shared/types'
import { PracticeProvider, type PlayerActions } from '../../../net/GameContext'
import { AuctionResultScreen } from '../AuctionResultScreen'
import { PlayerShell } from '../PlayerRoute'
import { PracticeGame } from './practice'
import { tourSteps } from './steps'
import { TourOverlay } from './TourOverlay'

/**
 * The first minute: the student plays one auction and one order on the game's own screens, over a
 * practice game (`practice.ts`), with everything but the next thing to tap dimmed. Skippable at any
 * moment, and nothing in it reaches the server.
 */
export function Training({ real, onExit }: { real: PlayerSnapshot; onExit: () => void }) {
  // Fixed at the start: the room may move on, or change mode, while the student is in here.
  const [game] = useState(() => new PracticeGame(real))
  const [steps] = useState(() => tourSteps(real.usesAuction))
  const [index, setIndex] = useState(() => {
    steps[0].enter?.(game)
    return 0
  })
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const root = useRef<HTMLDivElement>(null)
  const step = steps[index]

  const next = useCallback(() => {
    if (index + 1 >= steps.length) return onExit()
    steps[index + 1].enter?.(game)
    setIndex(index + 1)
  }, [game, index, onExit, steps])

  // Read through a ref: the screens hold on to the actions they were given across steps.
  const reached = useRef<(what: 'bid' | 'order') => void>(() => {})
  reached.current = (what) => {
    redraw()
    // The screens confirm with a toast, as in the game; here the next step says it.
    setTimeout(() => toast.dismiss(), 0)
    if (step.until === what) next()
  }

  const actions = useMemo<PlayerActions>(() => {
    const bid = async (list: { qty: number; price: number }[]) => {
      game.submitBid(list)
      reached.current('bid')
      return true
    }
    const none = async () => false
    return {
      submitBid: (qty, price) => bid([{ qty, price }]),
      submitSweep: bid,
      placeOrder: async (side, qty, price) => {
        const ok = game.placeOrder(side, qty, price)
        if (ok) reached.current('order')
        return ok
      },
      cancelOrder: async (id) => {
        const ok = game.cancelOrder(id)
        redraw()
        return ok
      },
      setBorrow: none,
      abate: none,
      sendChat: none,
      vote: none,
      leave: () => {},
    }
  }, [game])

  // Through a ref as well: the room keeps sending snapshots meanwhile, and none may restart the wait.
  const latestNext = useRef(next)
  latestNext.current = next
  useEffect(() => {
    if (step.autoMs === undefined) return
    const timer = setTimeout(() => latestNext.current(), step.autoMs)
    return () => clearTimeout(timer)
  }, [step])

  const snap = game.snapshot()
  return (
    <PracticeProvider actions={actions}>
      <div ref={root}>
        <PlayerShell
          snap={snap}
          body={game.phase === 'result' ? <AuctionResultScreen snap={snap} /> : undefined}
          overlay={
            <TourOverlay
              root={root}
              step={step}
              text={step.text(snap)}
              index={index}
              count={steps.length}
              gameStarted={real.phase !== 'lobby'}
              onNext={next}
              onExit={onExit}
            />
          }
        />
      </div>
    </PracticeProvider>
  )
}
