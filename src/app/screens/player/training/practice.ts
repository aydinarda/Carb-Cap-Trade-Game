import { buildMarketView, clearAuction, matchOrder, round1 } from '@shared/engine'
import { cancelOrder } from '@shared/engine/orderBook'
import type { AuctionBid, AuctionStep } from '@shared/engine/auction'
import { addPrice, liveChart } from '@shared/engine/priceBars'
import type { EnergyCrisis, Order, OrderSide, PlayerSnapshot, PriceBar, TechUnlock, Trade } from '@shared/types'

/**
 * The game the training is played on: one company, a handful of made-up rivals, no server.
 *
 * It produces the same `PlayerSnapshot` a real room sends, so the training shows the game's own
 * screens rather than pictures of them, and it clears and matches with the game's own engine, so
 * what a student sees happen to a bid here is what will happen to one in class. The quantities are
 * round and fixed: 100 credits short before the auction, 40 after it. The rivals' prices are given
 * for a last-round price of 25 and move with the room's own, so the bid the form proposes always
 * lands in the same place among them.
 */

const YEAR = 11
const PRICED_AT = 25
/** Credits still missing when the auction opens, and when the market does. */
const AUCTION_NEED = 100
const MARKET_NEED = 40
/** Supply left for this company at its first price once the two dearer rivals are served. */
const RIVAL_BIDS = [
  { playerId: 'R1', qty: 180, price: 34 },
  { playerId: 'R2', qty: 120, price: 29 },
]
const SUPPLY = 300 + AUCTION_NEED - MARKET_NEED

const RIVAL_ORDERS: { playerId: string; side: OrderSide; qty: number; price: number }[] = [
  { playerId: 'R1', side: 'sell', qty: 25, price: 26 },
  { playerId: 'R2', side: 'sell', qty: 30, price: 28 },
  { playerId: 'R3', side: 'sell', qty: 20, price: 31 },
  { playerId: 'R4', side: 'buy', qty: 20, price: 24 },
  { playerId: 'R5', side: 'buy', qty: 35, price: 23 },
  { playerId: 'R6', side: 'buy', qty: 15, price: 22 },
]

/** One event that ends after its rounds and one that stays, for the announcements step. */
const CRISIS: EnergyCrisis = { announcedIn: YEAR, fromYear: YEAR, toYear: YEAR + 1, magnitude: 0.1 }
const TECH: TechUnlock = {
  id: 'practice',
  label: 'Technology breakthrough',
  announcedIn: YEAR,
  fromYear: YEAR,
  lifetimeCap: 0.7,
  scope: null,
}

export type PracticePhase = 'cap' | 'result' | 'trade'

export class PracticeGame {
  phase: PracticePhase
  year = YEAR
  bid: AuctionBid | null = null
  private clearing: number | null = null
  private award: number | null = null
  private eventsOn = false
  private readonly orders: Order[] = []
  private readonly trades: Trade[] = []
  private readonly priceBars: PriceBar[] = []
  private seq = 0
  private readonly you: string
  private readonly planned: number
  private readonly free: number

  /** `real`: the student's own snapshot. Its company, sector and mode carry over; its game does not. */
  constructor(private readonly real: PlayerSnapshot) {
    this.you = real.you.id
    // Under hybrid the free share comes first and the auction covers the rest; with no auction the
    // free credits already cover all but what the market step buys.
    this.free = !real.usesAuction ? 60 : real.capMode === 'hybrid' ? 50 : 0
    this.planned = this.free + (real.usesAuction ? AUCTION_NEED : MARKET_NEED)
    this.phase = real.usesAuction ? 'cap' : 'trade'
    for (const o of RIVAL_ORDERS) this.enter(o.playerId, o.side, o.qty, this.scaled(o.price))
  }

  /** A price written for a last-round price of 25, at the room's own. */
  private scaled(price: number): number {
    return round1((price * this.real.referencePrice) / PRICED_AT)
  }

  private enter(playerId: string, side: OrderSide, qty: number, price: number) {
    this.seq += 1
    const order: Order = {
      id: `o${this.seq}`,
      playerId,
      side,
      qty: round1(qty),
      remaining: round1(qty),
      price: round1(price),
      status: 'open',
      seq: this.seq,
    }
    const { trades } = matchOrder(this.orders, order, () => `t${this.trades.length + 1}-${++this.seq}`)
    this.trades.push(...trades)
    // No clock in here: every trade is a bar of its own.
    for (const t of trades) addPrice(this.priceBars, YEAR, this.priceBars.length, t.price)
  }

  submitBid(steps: AuctionStep[]) {
    if (steps.length === 0) return
    this.bid = {
      qty: round1(steps.reduce((s, x) => s + x.qty, 0)),
      price: Math.max(...steps.map((x) => x.price)),
      steps: [...steps].sort((a, b) => b.price - a.price),
    }
  }

  closeAuction() {
    const bids: Record<string, AuctionBid> = Object.fromEntries(
      RIVAL_BIDS.map((b) => [b.playerId, { qty: b.qty, price: this.scaled(b.price) }]),
    )
    if (this.bid) bids[this.you] = this.bid
    const { clearingPrice, awarded } = clearAuction(bids, SUPPLY, round1(this.real.referencePrice * 0.9))
    this.clearing = clearingPrice
    this.award = awarded[this.you] ?? 0
    this.phase = 'result'
  }

  openMarket() {
    this.phase = 'trade'
  }

  placeOrder(side: OrderSide, qty: number, price: number): boolean {
    if (!(qty > 0) || !(price > 0) || (side === 'sell' && qty > this.held())) return false
    this.enter(this.you, side, qty, price)
    return true
  }

  cancelOrder(id: string): boolean {
    return cancelOrder(this.orders, this.you, id)
  }

  /** Somebody else takes what is still waiting of the student's orders. */
  fillRest() {
    for (const o of this.orders.filter((x) => x.playerId === this.you && x.status === 'open')) {
      this.enter('R7', o.side === 'buy' ? 'sell' : 'buy', o.remaining, o.price)
    }
  }

  showEvents() {
    this.eventsOn = true
  }

  /** On to the round after the crisis: its line turns grey, the technology's does not. */
  endCrisis() {
    this.year = CRISIS.toYear + 1
  }

  private held(): number {
    const net = this.trades.reduce(
      (s, t) => s + (t.buyerId === this.you ? t.qty : 0) - (t.sellerId === this.you ? t.qty : 0),
      0,
    )
    return round1(this.free + (this.award ?? 0) + net)
  }

  snapshot(): PlayerSnapshot {
    const { real, planned } = this
    const auction = real.usesAuction
    const mine = (t: Trade) => t.buyerId === this.you || t.sellerId === this.you
    return {
      ...real,
      phase: this.phase === 'cap' ? 'cap' : 'trade',
      currentYear: this.year,
      abatementLifetimeCap: 0.5,
      abatementRoundCeiling: 0.2,
      abatementCostFactor: 1,
      subsidy: null,
      rateCut: null,
      nuclearClosure: null,
      freeAllocationCut: null,
      borrowLimitRule: null,
      referendum: null,
      energyCrisis: this.eventsOn ? CRISIS : null,
      techUnlock: this.eventsOn ? TECH : null,
      auctionSupply: auction ? SUPPLY : 0,
      auctionPrice: this.clearing,
      auctionResultMs: null,
      sectorBenchmark: real.capMode === 'hybrid' ? this.free * 2 : null,
      sectorAverage: null,
      prevMarketPrice: null,
      priceChart: this.phase === 'trade' ? liveChart(this.priceBars) : null,
      market: this.phase === 'trade' ? buildMarketView(this.orders, this.trades) : null,
      classAggregate: null,
      leaderboard: null,
      you: {
        ...real.you,
        emissions: Object.fromEntries(
          [0.86, 0.9, 0.95, 0.92, 0.97, 1.02, 0.99, 1.04, 1.01, 1].map((f, i) => [i + 1, round1(planned * f)]),
        ),
        score: 0,
        freeAllocation: this.free,
        auctionBid: this.bid,
        borrow: null,
        screening: null,
        investigation: null,
        auctionAward: this.award,
        myTrades: this.trades.filter(mine).reverse(),
        myOrders: this.orders
          .filter((o) => o.playerId === this.you)
          .map(({ playerId: _, ...o }) => o)
          .reverse(),
        abatementInForce: 0,
        abatementCommitted: 0,
        unabatedExpected: planned,
        abatementFixedCost: round1(planned * 1.5),
        banked: 0,
        creditsHeld: this.held(),
        plannedEmission: planned,
        expectedEmission: planned,
        realized: null,
        netPosition: null,
        settlement: null,
      },
    }
  }
}
