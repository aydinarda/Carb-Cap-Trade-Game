import type { PlayerSnapshot } from '@shared/types'
import type { PracticeGame } from './practice'

/**
 * The training, tap by tap. The student does each thing on the real screen; the bubble only points
 * at it. Keep a bubble to seven words (pinned in the tests): if a step needs reading, it is wrong.
 * The first one is longer on purpose: it says why the student is buying at all.
 */
export interface TourStep {
  id: string
  /** The `data-tour` mark of the thing to tap or look at; null for the last card. */
  target: string | null
  /**
   * What moves the training on: a click on the target itself, the bid or the order reaching the
   * practice game, or, for something only to look at, a tap anywhere.
   */
  until: 'click' | 'bid' | 'order' | 'tap'
  text: (snap: PlayerSnapshot) => string
  /** What happens in the practice game as the step begins. */
  enter?: (game: PracticeGame) => void
  /** Moves on by itself after this long, to show something happening on its own. */
  autoMs?: number
}

const gapOf = (snap: PlayerSnapshot) =>
  Math.round((snap.you.plannedEmission - (snap.you.creditsHeld ?? 0)) * 10) / 10
const bought = (snap: PlayerSnapshot) =>
  Math.round(snap.you.myTrades.reduce((s, t) => s + (t.buyerId === snap.you.id ? t.qty : 0), 0) * 10) / 10
const waiting = (snap: PlayerSnapshot) =>
  Math.round(snap.you.myOrders.reduce((s, o) => s + (o.status === 'open' ? o.remaining : 0), 0) * 10) / 10

const AUCTION: TourStep[] = [
  {
    id: 'need',
    target: 'auction-need',
    until: 'tap',
    text: () => 'In the auction, you need this many tonnes at about this price to avoid a penalty',
  },
  { id: 'sweep', target: 'add-step', until: 'click', text: () => 'Add a second, cheaper bid: a sweep' },
  { id: 'bid', target: 'submit-bid', until: 'bid', text: () => 'Send your bid' },
  {
    id: 'result',
    target: 'auction-bars',
    until: 'tap',
    text: () => 'Green: you won. Grey: you did not',
    enter: (g) => g.closeAuction(),
  },
]

const MARKET: TourStep[] = [
  {
    id: 'max',
    target: 'max-qty',
    until: 'click',
    text: (s) => `Still ${gapOf(s)} short. Tap Max`,
    enter: (g) => g.openMarket(),
  },
  { id: 'price', target: 'best-ask', until: 'click', text: () => 'Tap the lowest price on offer' },
  { id: 'buy', target: 'place-order', until: 'order', text: () => 'Place your buy order' },
  {
    id: 'partly',
    target: 'my-orders',
    until: 'tap',
    text: (s) => `${bought(s)} bought, ${waiting(s)} still waiting`,
    autoMs: 3000,
  },
  {
    id: 'filled',
    target: 'my-orders',
    until: 'tap',
    text: (s) => `Someone sold: all ${bought(s)} bought`,
    enter: (g) => g.fillRest(),
  },
  { id: 'sell', target: 'side-sell', until: 'click', text: () => 'Extra credits? Sell them here' },
  {
    id: 'events',
    target: 'announcements',
    until: 'tap',
    text: () => 'News lands here. Red: it counts now',
    enter: (g) => g.showEvents(),
  },
  {
    id: 'events-over',
    target: 'announcements',
    until: 'tap',
    text: () => 'Later: grey is over, red stays',
    enter: (g) => g.endCrisis(),
  },
  { id: 'done', target: null, until: 'tap', text: () => 'You are ready!' },
]

/** With no auction in the mode, the training starts in the market. */
export function tourSteps(usesAuction: boolean): TourStep[] {
  return usesAuction ? [...AUCTION, ...MARKET] : MARKET
}
