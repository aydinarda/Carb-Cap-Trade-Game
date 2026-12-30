import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { CapMode, PlayerSnapshot } from '@shared/types'
import { Session } from '../../../../../../server/session'
import { playerSnapshot } from '../../../../../../server/views'
import { GameProvider, PracticeProvider, type PlayerActions } from '../../../../net/GameContext'
import { AuctionResultScreen } from '../../AuctionResultScreen'
import { PlayerShell } from '../../PlayerRoute'
import { PracticeGame } from '../practice'
import { tourSteps } from '../steps'

/** What the training starts from: a student's snapshot in the lobby of a real room. */
function lobby(mode: CapMode): PlayerSnapshot {
  const s = new Session(mode, 1)
  const { player } = s.addPlayer('Alice', 'Transport')
  return playerSnapshot(s, player.id)
}

const sweep = (ref: number) => [
  { qty: 100, price: ref },
  { qty: 100, price: Math.round(ref * 8) / 10 },
]

/** Does what the step asks for, the way the screens do it. */
function act(game: PracticeGame, id: string, ref: number) {
  if (id === 'bid') game.submitBid(sweep(ref))
  if (id === 'buy') {
    const snap = game.snapshot()
    const need = snap.you.plannedEmission - (snap.you.creditsHeld ?? 0)
    expect(game.placeOrder('buy', need, snap.market!.asks[0].price)).toBe(true)
  }
}

const none = async () => false
const actions: PlayerActions = {
  submitBid: none,
  submitSweep: none,
  setBorrow: none,
  placeOrder: none,
  cancelOrder: none,
  abate: none,
  sendChat: none,
  vote: none,
  leave: () => {},
}

function screenOf(game: PracticeGame): string {
  const snap = game.snapshot()
  return renderToStaticMarkup(
    <GameProvider>
      <PracticeProvider actions={actions}>
        <PlayerShell
          snap={snap}
          body={game.phase === 'result' ? <AuctionResultScreen snap={snap} /> : undefined}
        />
      </PracticeProvider>
    </GameProvider>,
  )
}

const MODES: CapMode[] = ['auctioning', 'hybrid', 'grandfathering', 'benchmarking']

describe('the practice game', () => {
  it('wins 60 of the first step and nothing of the second, then buys the other 40', () => {
    const game = new PracticeGame(lobby('auctioning'))
    game.submitBid(sweep(25))
    game.closeAuction()
    expect(game.snapshot().you.auctionAward).toBe(60)
    expect(game.snapshot().auctionPrice).toBe(25)

    game.openMarket()
    expect(game.placeOrder('buy', 40, 26)).toBe(true)
    expect(game.snapshot().you.myOrders[0]).toMatchObject({ qty: 40, remaining: 15, status: 'open' })

    game.fillRest()
    const after = game.snapshot()
    expect(after.you.myOrders[0]).toMatchObject({ remaining: 0, status: 'filled' })
    expect(after.you.creditsHeld).toBe(after.you.plannedEmission)
  })

  it.each([12, 40, 73.4])('tells the same story when the last round closed at %s', (ref) => {
    const game = new PracticeGame({ ...lobby('auctioning'), referencePrice: ref })
    game.submitBid(sweep(ref))
    game.closeAuction()
    expect(game.snapshot().you.auctionAward).toBe(60)
    game.openMarket()
    expect(game.placeOrder('buy', 40, game.snapshot().market!.asks[0].price)).toBe(true)
    expect(game.snapshot().you.myOrders[0].remaining).toBe(15)
  })

  it('refuses a sale of credits the company does not hold, as the game does', () => {
    const game = new PracticeGame(lobby('grandfathering'))
    expect(game.placeOrder('sell', 1000, 25)).toBe(false)
  })

  it('ends one event and keeps the other', () => {
    const game = new PracticeGame(lobby('auctioning'))
    game.openMarket()
    game.showEvents()
    expect(screenOf(game)).toContain('2 active')
    game.endCrisis()
    expect(screenOf(game)).toContain('1 active')
  })
})

describe.each(MODES)('the training under %s', (mode) => {
  const real = lobby(mode)
  const steps = tourSteps(real.usesAuction)

  it('finds what each step points at on the real screen, in a few words', () => {
    const game = new PracticeGame(real)
    for (const step of steps) {
      step.enter?.(game)
      const text = step.text(game.snapshot())
      // Seven words, but for the first: it says why the student is buying at all.
      expect(text.split(/\s+/).length, `${step.id}: ${text}`).toBeLessThanOrEqual(step.id === 'need' ? 16 : 7)
      expect(text).not.toMatch(/NaN|undefined/)
      if (step.target !== null) expect(screenOf(game), step.id).toContain(`data-tour="${step.target}"`)
      act(game, step.id, real.referencePrice)
    }
    const { you } = game.snapshot()
    expect(you.creditsHeld).toBe(you.plannedEmission)
  })

  it('starts at the auction only where there is one', () => {
    expect(steps[0].id).toBe(real.usesAuction ? 'need' : 'max')
  })
})
