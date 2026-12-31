import { describe, expect, it } from 'vitest'
import {
  buildMarketView,
  createRng,
  expectedEmission,
  installCost,
  installValue,
  isPureTrader,
  openSellRemaining,
  round1,
} from '../../shared/engine'
import * as compliance from '../bots/compliance'
import * as marketMaker from '../bots/marketMaker'
import * as noise from '../bots/noise'
import * as planner from '../bots/planner'
import * as speculator from '../bots/speculator'
import { auctionReference, botAvgCost, disperse, priceCeiling, referencePrice, sellCapacity, trySubmitSweep } from '../bots/helpers'
import { Session } from '../session'
import { bankWeights, sweepWeights } from '../bots/sweepShape'
import { resolveConfig, type DeepPartial, type GameConfig } from '../../shared/config'
import { BENCHMARK_STRINGENCY, NOISE_SECTOR } from '../../shared/constants'
import type { BotCtx, BotRuntime } from '../bots/types'

const ARCHETYPES = { compliance, marketMaker, speculator, noise }

/**
 * `rt` is a parameter so a caller can keep ONE runtime across ticks, the way `BotManager`
 * does. A fresh `{}` per call — the previous behaviour — silently disabled everything the
 * runtime carries: the resting-quote ids, the once-a-year install lock, and the market
 * maker's opening quiet period, which counts ticks and so never advanced past its first.
 */
function ctxFor(s: Session, botId: string, seed = 42, rt: BotRuntime = {}): BotCtx {
  const rec = s.currentYearRecord()
  return {
    session: s,
    bot: s.getPlayer(botId)!,
    rng: createRng(seed),
    rt,
    // stepBots builds this once per tick and shares it; rebuild it here so each call
    // sees the book as it stands right now.
    market: buildMarketView(rec?.orders ?? [], rec?.trades ?? []),
  }
}

/** Ticks the maker past its quiet opening on one persistent runtime, then returns it. */
function warmMaker(s: Session, mmId: string, seed = 42): BotRuntime {
  const rt: BotRuntime = {}
  const quiet = s.state.config.bots.marketMaker.quietTicks
  for (let i = 0; i < quiet; i++) marketMaker.trade(ctxFor(s, mmId, seed, rt))
  return rt
}

describe('bot helpers', () => {
  it('disperse clamps into (0.1, penaltyRate]', () => {
    expect(disperse(10, 0, 20)).toBe(10)
    expect(disperse(100, 0, 20)).toBe(20) // above ceiling → clamped
    expect(disperse(-5, 0, 20)).toBe(0.1) // below floor → clamped
    expect(disperse(10, 0.5, 20)).toBe(15) // +50% bias
  })

  it('referencePrice falls back to the opening anchor before the first auction clears', () => {
    const s = new Session('auctioning', 1)
    s.addPlayer('A', 'Power & Utilities')
    s.startYear() // cap stage — no auction price yet
    // Derived, not restated: the anchor is a calibration knob and has already moved from
    // half the fine to a quarter of it. The RULE — fall back to the anchor — is the invariant.
    const { penaltyRate, openingReferenceFraction } = s.state.config.market
    expect(referencePrice(s)).toBe(penaltyRate * openingReferenceFraction)
  })

  it('referencePrice tracks THIS year\'s auction clearing once it has run', () => {
    // Reserve off: this is about where the reference comes from, not about a price floor.
    const s = new Session('auctioning', 1, { allocation: { auctionReserveFrac: 0 } })
    s.addPlayer('A', 'Power & Utilities')
    s.startYear()
    s.submitBid('P1', 100, 15)
    s.closeCapStage() // auction clears → clearing price is the fresh anchor
    const clearing = s.currentYearRecord()!.auctionPrice!
    expect(clearing).toBeGreaterThan(0)
    expect(referencePrice(s)).toBe(clearing)
  })

  it('sellCapacity = held − open asks; botAvgCost from auction spend', () => {
    const s = new Session('auctioning', 1, { allocation: { auctionReserveFrac: 0 } })
    s.addPlayer('A', 'Power & Utilities') // P1
    s.startYear()
    s.submitBid('P1', 100, 15)
    s.closeCapStage()
    const rec = s.currentYearRecord()!
    s.openTrade()

    // Only auction inventory → average cost is the clearing price.
    expect(botAvgCost(rec, 'P1')).toBeCloseTo(rec.auctionPrice!, 5)
    // Nobody acquired anything under this id → null.
    expect(botAvgCost(rec, 'P2')).toBe(null)

    const held = s.creditsHeld('P1')
    expect(sellCapacity(s, rec, 'P1')).toBe(held)
    s.placeOrder('P1', 'sell', 10, 18) // rests (no crossing bid)
    expect(sellCapacity(s, rec, 'P1')).toBe(round1(held - 10))
  })
})

describe('bot archetypes — single tick', () => {
  for (const [name, arch] of Object.entries(ARCHETYPES)) {
    it(`${name}: auction submits a bid and trade never shorts`, () => {
      const s = new Session('auctioning', 1)
      const bot = s.addBot(name as 'compliance') // one bot of this type
      s.addPlayer('Human', 'Transport') // a counterparty in the roster
      s.startYear()

      const ctx = ctxFor(s, bot.id)
      arch.auction(ctx)
      const bid = s.currentYearRecord()!.auctionBid[bot.id]
      expect(bid).toBeDefined()
      // Every bot bids a five-step sweep around its price.
      expect(bid.steps).toHaveLength(5)

      s.closeCapStage()
      s.openTrade()
      // Several ticks must never throw and never break the no-shorting invariant.
      for (let i = 0; i < 6; i++) arch.trade(ctx)
      const rec = s.currentYearRecord()!
      expect(openSellRemaining(rec.orders, bot.id)).toBeLessThanOrEqual(
        s.creditsHeld(bot.id) + 1e-9,
      )
    })
  }
})

describe('grandfathering bots', () => {
  it('sells trader bots an opening book so a market maker can quote both sides', () => {
    const s = new Session('grandfathering', 1)
    const mm = s.addBot('marketMaker')
    s.addPlayer('Human', 'Power & Utilities')
    s.addBot('compliance')
    s.startYear()
    const rec = s.currentYearRecord()!

    // The bug this pins: grandfathering used to price regulatorGranted at 0, which made
    // seedTraderBots bail, leaving the market maker with nothing to sell.
    expect(rec.primaryPrice).toBeGreaterThan(0)
    expect(rec.regulatorGranted[mm.id]).toBeGreaterThan(0)
    // A financial player has no history to grandfather, so it draws no free allocation.
    expect(rec.freeAllocation[mm.id]).toBe(0)

    s.closeCapStage()
    s.openTrade()
    marketMaker.trade(ctxFor(s, mm.id, 42, warmMaker(s, mm.id)))
    const own = rec.orders.filter((o) => o.playerId === mm.id && o.status === 'open')
    expect(own.some((o) => o.side === 'buy')).toBe(true)
    expect(own.some((o) => o.side === 'sell')).toBe(true)
  })

  it('does not let a trader bot dilute the real emitters\' allocation', () => {
    const withoutBot = new Session('grandfathering', 3)
    withoutBot.addPlayer('Alice', 'Power & Utilities')
    withoutBot.startYear()
    const soloAlice = withoutBot.currentYearRecord()!.freeAllocation.P1

    const withBot = new Session('grandfathering', 3)
    withBot.addPlayer('Alice', 'Power & Utilities')
    withBot.addBot('marketMaker')
    withBot.startYear()
    expect(withBot.currentYearRecord()!.freeAllocation.P1).toBe(soloAlice)
  })

  it('tightens with the LRF only when the scenario asks for it', () => {
    // The control arm has to opt OUT explicitly now: the shipped default applies the
    // reduction to grandfathering, so an unconfigured session is no longer the flat one.
    const flat = new Session('grandfathering', 1, {
      allocation: { applyLRFToGrandfathering: false, capReductionFactor: 0.9 },
    })
    flat.addPlayer('Alice', 'Power & Utilities')
    flat.startYear()
    const flatYear11 = flat.currentYearRecord()!.freeAllocation.P1

    const tightening = new Session('grandfathering', 1, {
      allocation: { applyLRFToGrandfathering: true, capReductionFactor: 0.9 },
    })
    tightening.addPlayer('Alice', 'Power & Utilities')
    tightening.startYear()
    // Year 11 is the exponent origin, so both start equal…
    expect(tightening.currentYearRecord()!.freeAllocation.P1).toBe(flatYear11)
    for (const s of [flat, tightening]) {
      s.closeCapStage()
      s.openTrade()
      s.closeTrade()
      s.advanceYear()
    }
    // …and only the opted-in session shrinks in year 12.
    expect(tightening.currentYearRecord()!.freeAllocation.P1).toBeLessThan(
      flat.currentYearRecord()!.freeAllocation.P1,
    )
  })
})

/**
 * Corrections to bot behaviour, each behind a `bots.fixes` flag. The two market-maker ones
 * now ship ON (they are what stopped the makers hoarding the entire auction pool); the rest
 * are still off. Every arm below sets the flag it is testing EXPLICITLY on both sides, so
 * these keep meaning what they say if a default moves again. All were found by a
 * price-calibration sweep — see sim/sweeps/price-calibration.ts.
 */
describe('noise bots: a small emitter in the Noise sector (2026-11-13)', () => {
  const withNoise = (mode: ConstructorParameters<typeof Session>[0], override?: DeepPartial<GameConfig>) => {
    const s = new Session(mode, 9, override)
    const bot = s.addBot('noise')
    s.addPlayer('Human', 'Transport')
    return { s, bot }
  }

  it('sits in its own sector with a flat history at bots.noise.emission', () => {
    const { bot } = withNoise('hybrid')
    expect(bot.industry).toBe(NOISE_SECTOR)
    expect(Object.values(bot.emissions)).toEqual(Array(10).fill(20))
    const { bot: bigger } = withNoise('hybrid', { bots: { noise: { emission: 35 } } })
    expect(bigger.emissions[10]).toBe(35)
  })

  it('draws as much from the seeded stream as an industry bot, so nobody after it moves', () => {
    const after = (first: 'noise' | 'compliance') => {
      const s = new Session('hybrid', 4)
      s.addBot(first)
      return s.addBot('compliance')
    }
    const a = after('noise')
    const b = after('compliance')
    expect(a.industry).toBe(b.industry)
    expect(a.emissions).toEqual(b.emissions)
  })

  it('is allocated by the normal rules of each mode', () => {
    const free = (mode: ConstructorParameters<typeof Session>[0]) => {
      const { s, bot } = withNoise(mode)
      s.startYear()
      return s.currentYearRecord()!.freeAllocation[bot.id] ?? 0
    }
    // Benchmarking: its sector average is its own emission, at the industries' stringency.
    expect(free('benchmarking')).toBeCloseTo(round1(20 * BENCHMARK_STRINGENCY), 5)
    // Hybrid: the Noise sector has no free share, so it buys at the auction.
    expect(free('hybrid')).toBe(0)
    expect(free('auctioning')).toBe(0)
    // Grandfathering: in proportion to its (small) past emission.
    const gf = free('grandfathering')
    expect(gf).toBeGreaterThan(0)
    expect(gf).toBeLessThan(40)
  })

  it('cannot abate: the Noise sector has no curve', () => {
    const { s, bot } = withNoise('hybrid')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    expect(() => s.setAbatement(bot.id, 0.1)).toThrow(/no abatement option/)
  })

  it('still trades, its price anchored on the market', () => {
    const { s, bot } = withNoise('benchmarking')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    let acted = false
    for (let seed = 1; seed <= 10 && !acted; seed++) acted = noise.trade(ctxFor(s, bot.id, seed))
    expect(acted).toBe(true)
    const own = s.currentYearRecord()!.orders.filter((o) => o.playerId === bot.id)
    expect(own.length).toBeGreaterThan(0)
    expect(own.every((o) => o.price > 0 && o.price <= priceCeiling(s))).toBe(true)
  })

  // The user, 2026-11-15: its target is to hold what it will emit, so it asks for what it needs.
  // Until then every order was one `size` lot (4 t): at the auction that was a fifth of a
  // year's need at best, so it never covered and rolled a growing debt.
  const inTrade = (mode: ConstructorParameters<typeof Session>[0]) => {
    const { s, bot } = withNoise(mode)
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    return { s, bot, rec: s.currentYearRecord()! }
  }
  const slipBounds = () => {
    const { size, sizeJitter } = resolveConfig().bots.noise
    return [round1(size * (1 - sizeJitter)), round1(size * (1 + sizeJitter))]
  }

  it('asks the auction for everything it needs, a carried debt included', () => {
    const { s, bot } = withNoise('auctioning')
    s.startYear()
    const rec = s.currentYearRecord()!
    const planned = s.plannedEmission(bot.id)
    expect(planned).toBeGreaterThan(resolveConfig().bots.noise.size) // or one lot would cover it anyway
    expect(noise.auction(ctxFor(s, bot.id))).toBe(true)
    expect(rec.auctionBid[bot.id].qty).toBeCloseTo(planned, 5)
    rec.carriedIn[bot.id] = -15
    noise.auction(ctxFor(s, bot.id))
    expect(rec.auctionBid[bot.id].qty).toBeCloseTo(planned + 15, 5)
    // Covered already: it bids for nothing.
    rec.carriedIn[bot.id] = planned
    delete rec.auctionBid[bot.id]
    expect(noise.auction(ctxFor(s, bot.id))).toBe(false)
    expect(rec.auctionBid[bot.id]).toBeUndefined()
  })

  it('asks the market for exactly what is missing, a carried debt included', () => {
    let buys = 0
    for (let seed = 1; seed <= 40; seed++) {
      const { s, bot, rec } = inTrade('auctioning')
      rec.carriedIn[bot.id] = -12
      const need = round1(s.plannedEmission(bot.id) - s.creditsHeld(bot.id))
      expect(need).toBeCloseTo(s.plannedEmission(bot.id) + 12, 5)
      noise.trade(ctxFor(s, bot.id, seed))
      for (const o of rec.orders.filter((o) => o.playerId === bot.id)) {
        // It holds nothing, so a wrong-side sell cannot be placed: every order is its buy.
        expect(o.side).toBe('buy')
        expect(o.qty).toBe(need)
        buys += 1
      }
    }
    expect(buys).toBeGreaterThan(10)
  })

  it('slips to the wrong side with one small lot, never with its position', () => {
    const [lo, hi] = slipBounds()
    let buys = 0
    let sells = 0
    for (let seed = 1; seed <= 80; seed++) {
      const { s, bot, rec } = inTrade('auctioning')
      rec.regulatorGranted[bot.id] = 10 // holds half of what it will emit
      const need = round1(s.plannedEmission(bot.id) - s.creditsHeld(bot.id))
      expect(need).toBeGreaterThan(hi)
      noise.trade(ctxFor(s, bot.id, seed))
      for (const o of rec.orders.filter((o) => o.playerId === bot.id)) {
        if (o.side === 'buy') {
          expect(o.qty).toBe(need)
          buys += 1
        } else {
          expect(o.qty).toBeGreaterThanOrEqual(lo)
          expect(o.qty).toBeLessThanOrEqual(hi)
          sells += 1
        }
      }
    }
    expect(sells).toBeGreaterThan(0)
    expect(buys).toBeGreaterThan(sells)
  })

  it('sells only what it holds beyond its emission', () => {
    const [lo, hi] = slipBounds()
    let sells = 0
    for (let seed = 1; seed <= 40; seed++) {
      // Benchmarking hands it a little more than it emits.
      const { s, bot, rec } = inTrade('benchmarking')
      const surplus = round1(s.creditsHeld(bot.id) - s.plannedEmission(bot.id))
      expect(surplus).toBeGreaterThan(0)
      noise.trade(ctxFor(s, bot.id, seed))
      for (const o of rec.orders.filter((o) => o.playerId === bot.id)) {
        if (o.side === 'sell') {
          expect(o.qty).toBe(surplus)
          sells += 1
        } else {
          expect(o.qty).toBeGreaterThanOrEqual(lo)
          expect(o.qty).toBeLessThanOrEqual(hi)
        }
      }
    }
    expect(sells).toBeGreaterThan(10)
  })

  it('refuses a non-positive emission', () => {
    expect(() => resolveConfig({ bots: { noise: { emission: 0 } } })).toThrow(/bots.noise.emission/)
  })
})

describe('bots.fixes', () => {
  it('noiseAbatement has no effect since noise bots sit in the Noise sector (no abatement curve)', () => {
    // The flag used to decide whether a careless trader also retrofits. Since 2026-11-13 a noise
    // bot is a small emitter in the bots-only `Noise` sector, which has no curve: it never
    // installs, whichever way the flag is set.
    const run = (invests: boolean) => {
      const s = new Session('benchmarking', 5, {
        bots: { fixes: { noiseAbatement: invests } },
      })
      const bot = s.addBot('noise')
      s.addPlayer('Human', 'Transport')
      s.startYear()
      s.closeCapStage()
      s.openTrade()
      for (let i = 0; i < 4; i++) noise.trade(ctxFor(s, bot.id))
      return s.getPlayer(bot.id)!
    }

    expect(run(false).abatementCommitted).toBe(0)
    expect(run(true).abatementCommitted).toBe(0)
  })

  it('a bot ticking all window installs once, not once per tick', () => {
    // The gate that makes the model survivable in a bot-driven market: compliance calls
    // setAbatement on EVERY tick, and every install step charges the retrofit fee again.
    // Thirty ticks must therefore cost exactly what one tick costs.
    const run = (ticks: number) => {
      const s = new Session('benchmarking', 5)
      const bot = s.addBot('compliance', 'Power & Utilities')
      s.addPlayer('Human', 'Transport')
      s.startYear()
      s.closeCapStage()
      s.openTrade()
      const ctx = ctxFor(s, bot.id)
      for (let i = 0; i < ticks; i++) {
        compliance.trade({ ...ctx, market: buildMarketView(
          s.currentYearRecord()!.orders,
          s.currentYearRecord()!.trades,
        ) })
      }
      return {
        spend: s.currentYearRecord()!.abatementSpend[bot.id] ?? 0,
        committed: s.getPlayer(bot.id)!.abatementCommitted,
      }
    }

    const once = run(1)
    const many = run(30)
    expect(once.committed).toBeGreaterThan(0) // the bot does invest, or this proves nothing
    expect(many.spend).toBe(once.spend)
    expect(many.committed).toBe(once.committed)
  })

  it('complianceReservation: what a firm will pay is the cut it is ALLOWED to make', () => {
    const make = (strict: boolean, lifetimeCap: number) => {
      // Both arms set the flag EXPLICITLY. It now ships on, so "pass nothing for the loose
      // arm" quietly made both arms strict and the comparison vacuous.
      const s = new Session('auctioning', 5, {
        abatement: { lifetimeCap },
        bots: { fixes: { complianceReservation: strict } },
      })
      const bot = s.addBot('compliance', 'Power & Utilities')
      s.addPlayer('Human', 'Transport')
      s.startYear()
      s.closeCapStage() // nobody bid, so the bot wins nothing and holds zero
      s.openTrade()
      expect(s.creditsHeld(bot.id)).toBe(0)
      compliance.trade(ctxFor(s, bot.id))
      const order = s
        .currentYearRecord()!
        .orders.find((o) => o.playerId === bot.id && o.side === 'buy')!
      return { price: order.price, ceiling: priceCeiling(s) }
    }

    // Holding nothing, the firm needs a 100% cut to cover itself. Whether that is a real
    // alternative depends on the LIFETIME CAP, and the reservation has to follow it:
    //
    //  - cap 1.0: a full cut is allowed, so the firm will pay up to what it costs —
    //    MAC(1) = a + b = 10 + 75 for Power & Utilities.
    const allowed = make(true, 1)
    expect(allowed.price).toBeCloseTo(85 - 0.5, 5)

    //  - cap 0.5 (what ships): a full cut is NOT allowed, so cutting cannot cover the
    //    shortfall at any price and the fine is the binding alternative. Quoting MAC(1) here
    //    would price a cut the engine refuses to let the firm make.
    const capped = make(true, 0.5)
    expect(capped.price).toBeCloseTo(capped.ceiling - 0.5, 5)

    // The loose boundary returns the ceiling at rCover === 1 regardless — that is the
    // defect the flag exists to compare against, and it is indistinguishable from the
    // capped case above precisely because both hit the ceiling.
    const loose = make(false, 1)
    expect(loose.price).toBeCloseTo(loose.ceiling - 0.5, 5)
  })

  it('marketMakerIncrementalBid: inventory stops compounding year over year', () => {
    const play = (fix: boolean) => {
      // Both arms are explicit: these two fixes ship ON, so `{}` would no longer be "off".
      const s = new Session('auctioning', 5, {
        bots: { fixes: { marketMakerIncrementalBid: fix, marketMakerShareByCount: false } },
      })
      const mm = s.addBot('marketMaker')
      s.addPlayer('A', 'Power & Utilities')
      s.addPlayer('B', 'Heavy Materials')
      const grants: number[] = []
      for (let y = 0; y < 3; y++) {
        if (y === 0) s.startYear()
        else s.advanceYear()
        marketMaker.auction(ctxFor(s, mm.id))
        s.closeCapStage()
        grants.push(s.currentYearRecord()!.regulatorGranted[mm.id] ?? 0)
        s.openTrade()
        s.closeTrade()
      }
      return grants
    }

    const loose = play(false)
    const fixed = play(true)
    // Unfixed, the target is re-bought in full every year regardless of what it already holds.
    expect(loose[2]).toBeGreaterThan(0)
    // Fixed, it only tops up the gap — so by year 3 it buys far less than it did unfixed.
    expect(fixed[2]).toBeLessThan(loose[2])
  })

  it('marketMakerShareByCount: N makers split the target instead of each taking all of it', () => {
    const grantFor = (share: boolean) => {
      const s = new Session('auctioning', 5, {
        bots: { fixes: { marketMakerShareByCount: share, marketMakerIncrementalBid: false } },
      })
      const mms = [s.addBot('marketMaker'), s.addBot('marketMaker'), s.addBot('marketMaker')]
      s.addPlayer('A', 'Power & Utilities')
      s.startYear()
      for (const mm of mms) marketMaker.auction(ctxFor(s, mm.id))
      const rec = s.currentYearRecord()!
      return rec.auctionBid[mms[0].id]?.qty ?? 0
    }
    expect(grantFor(true)).toBeCloseTo(grantFor(false) / 3, 1)
  })
})

describe('market makers do not trade with each other', () => {
  it('leaves a crossing maker-to-maker pair unfilled, and fills the same order for anyone else', () => {
    const s = new Session('benchmarking', 1)
    const a = s.addBot('marketMaker')
    const b = s.addBot('marketMaker')
    s.addPlayer('Human', 'Power & Utilities')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    // Maker A rests an ask that maker B's bid would cross outright.
    s.placeOrder(a.id, 'sell', 5, 40)
    s.placeOrder(b.id, 'buy', 5, 60)
    const rec = s.currentYearRecord()!
    expect(rec.trades).toHaveLength(0)
    // Both orders survive, open, untouched — the pair is vetoed, not consumed.
    expect(rec.orders.filter((o) => o.status === 'open')).toHaveLength(2)

    // The very same ask is available to an emitter.
    s.placeOrder('P3', 'buy', 5, 60)
    expect(rec.trades).toHaveLength(1)
    expect(rec.trades[0].sellerId).toBe(a.id)
    expect(rec.trades[0].price).toBe(40) // resting price, as always
  })

  it('does not block a maker from trading with a non-maker bot', () => {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    const compliance = s.addBot('compliance', 'Power & Utilities')
    s.addPlayer('Human', 'Transport')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    s.placeOrder(mm.id, 'sell', 5, 40)
    s.placeOrder(compliance.id, 'buy', 5, 60)
    expect(s.currentYearRecord()!.trades).toHaveLength(1)
  })
})

describe('the market maker sits out the opening of each year', () => {
  function opened() {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    s.addPlayer('A', 'Power & Utilities')
    s.addPlayer('B', 'Heavy Materials')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    return { s, mm }
  }

  it('places nothing for the first quietTicks, then quotes', () => {
    const { s, mm } = opened()
    const rt: BotRuntime = {}
    const quiet = s.state.config.bots.marketMaker.quietTicks
    const mine = () => s.currentYearRecord()!.orders.filter((o) => o.playerId === mm.id)

    for (let i = 0; i < quiet; i++) {
      marketMaker.trade(ctxFor(s, mm.id, 42, rt))
      expect(mine(), `tick ${i + 1} of the quiet period`).toHaveLength(0)
    }
    marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(mine().length).toBeGreaterThan(0)
  })

  it('goes quiet again when the next year opens', () => {
    const { s, mm } = opened()
    const rt: BotRuntime = {}
    const quiet = s.state.config.bots.marketMaker.quietTicks
    for (let i = 0; i <= quiet; i++) marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(s.currentYearRecord()!.orders.filter((o) => o.playerId === mm.id).length)
      .toBeGreaterThan(0)

    s.closeTrade()
    s.advanceYear()
    s.closeCapStage()
    s.openTrade()
    // A fresh year means a fresh silence — the counter is keyed on the year, not the bot.
    marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(s.currentYearRecord()!.orders.filter((o) => o.playerId === mm.id)).toHaveLength(0)
  })
})

describe('market maker quotes stay inside the band around the recent price', () => {
  it('buys at or below the recent price and sells at or above it', () => {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    s.addPlayer('A', 'Power & Utilities')
    s.addPlayer('B', 'Heavy Materials')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    // Print a few trades so the maker has a recent price to quote around.
    for (const px of [50, 52, 48, 51, 49]) {
      s.placeOrder('P2', 'sell', 2, px)
      s.placeOrder('P3', 'buy', 2, px)
    }
    const rec = s.currentYearRecord()!
    const ref = rec.trades.slice(-5).reduce((t, x) => t + x.price, 0) / 5
    const band = s.state.config.bots.marketMaker.bandFrac

    marketMaker.trade(ctxFor(s, mm.id, 42, warmMaker(s, mm.id)))
    const own = rec.orders.filter((o) => o.playerId === mm.id && o.status === 'open')
    const bid = own.find((o) => o.side === 'buy')!
    const ask = own.find((o) => o.side === 'sell')
    expect(bid.price).toBeGreaterThanOrEqual(ref * (1 - band) - 0.05)
    expect(bid.price).toBeLessThanOrEqual(ref + 0.05)
    if (ask) {
      expect(ask.price).toBeGreaterThanOrEqual(ref - 0.05)
      expect(ask.price).toBeLessThanOrEqual(ref * (1 + band) + 0.05)
    }
  })
})

describe('the market maker sells into a rise (bots.marketMaker.release, 2026-12-31)', () => {
  /** A maker sitting on 1,000 t in the second round, after a first one that closed at 50. */
  const secondRound = (config?: DeepPartial<GameConfig>) => {
    const s = new Session('benchmarking', 1, config)
    const mm = s.addBot('marketMaker')
    s.addPlayer('Seller', 'Power & Utilities')
    s.addPlayer('Buyer', 'Heavy Materials')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    print(s, 50)
    s.closeTrade()
    s.advanceYear()
    s.closeCapStage()
    s.openTrade()
    s.currentYearRecord()!.carriedIn[mm.id] = 1000
    return { s, mm, rt: warmMaker(s, mm.id) }
  }
  /** Five trades between the two companies: the recent price is `price` afterwards. */
  const print = (s: Session, price: number) => {
    for (let i = 0; i < 5; i++) {
      s.placeOrder('P2', 'sell', 1, price)
      s.placeOrder('P3', 'buy', 1, price)
    }
  }
  /** The maker's sell orders above the 40 t its ordinary quote is cut at. */
  const releases = (s: Session, id: string) =>
    s.currentYearRecord()!.orders
      .filter((o) => o.playerId === id && o.side === 'sell' && o.qty > s.state.config.bots.maxStep)
      .map((o) => ({ qty: o.qty, price: o.price }))
  /** What the maker brought into the market above its target. */
  const stock = (s: Session) => 1000 - s.state.config.bots.marketMaker.invFrac * s.circulatingCap()

  it('keeps its stock while the price stays under a 10% rise', () => {
    const { s, mm, rt } = secondRound()
    for (const price of [40, 50, 54.9]) {
      print(s, price)
      marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    }
    expect(releases(s, mm.id)).toEqual([])
  })

  it('offers 30% of it in one order past 10%, and another 30% past 20%, once each', () => {
    const { s, mm, rt } = secondRound()
    print(s, 56)
    for (let i = 0; i < 4; i++) marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    const first = { qty: round1(0.3 * stock(s)), price: 56 }
    expect(first.qty).toBeGreaterThan(100)
    expect(releases(s, mm.id)).toEqual([first])

    // Somebody buys everything it offers and the price goes on: the second step counts from the same stock.
    s.placeOrder('P3', 'buy', openSellRemaining(s.currentYearRecord()!.orders, mm.id), 60)
    print(s, 61)
    for (let i = 0; i < 4; i++) marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(releases(s, mm.id)).toEqual([first, { qty: first.qty, price: 61 }])
  })

  it('takes both steps at once after a jump, and waits at that price when the market falls back', () => {
    const { s, mm, rt } = secondRound()
    print(s, 70)
    marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    const both = releases(s, mm.id)
    expect(both).toEqual(Array(2).fill({ qty: round1(0.3 * stock(s)), price: 70 }))
    print(s, 45)
    for (let i = 0; i < 3; i++) marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(releases(s, mm.id)).toEqual(both)
    expect(s.creditsHeld(mm.id)).toBeGreaterThan(950)
  })

  it('has nothing to climb from in the first round, and starts over in the next one', () => {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    s.addPlayer('Seller', 'Power & Utilities')
    s.addPlayer('Buyer', 'Heavy Materials')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    s.currentYearRecord()!.carriedIn[mm.id] = 1000
    const rt = warmMaker(s, mm.id)
    print(s, 50) // twice the 25 the game opens at, which nobody ever paid
    marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(releases(s, mm.id)).toEqual([])

    for (const [close, price, steps] of [[50, 60, 2], [60, 68, 1]]) {
      s.closeTrade()
      s.advanceYear()
      s.closeCapStage()
      s.openTrade()
      s.currentYearRecord()!.carriedIn[mm.id] = 1000
      for (let i = 0; i < s.state.config.bots.marketMaker.quietTicks; i++) marketMaker.trade(ctxFor(s, mm.id, 42, rt))
      print(s, price)
      marketMaker.trade(ctxFor(s, mm.id, 42, rt))
      expect(releases(s, mm.id), `after a close at ${close}`).toHaveLength(steps)
    }
  })

  it('is off with no steps, and refuses steps it cannot honour', () => {
    const { s, mm, rt } = secondRound({ bots: { marketMaker: { release: [] } } })
    print(s, 80)
    marketMaker.trade(ctxFor(s, mm.id, 42, rt))
    expect(releases(s, mm.id)).toEqual([])
    const refused = (release: { rise: number; share: number }[]) =>
      expect(() => resolveConfig({ bots: { marketMaker: { release } } })).toThrow('bots.marketMaker.release')
    refused([{ rise: 0.2, share: 0.3 }, { rise: 0.1, share: 0.3 }])
    refused([{ rise: 0.1, share: 0.7 }, { rise: 0.2, share: 0.7 }])
    refused([{ rise: 0, share: 0.3 }])
  })
})

describe('bot archetypes under benchmarking (no primary auction)', () => {
  for (const [name, arch] of Object.entries(ARCHETYPES)) {
    it(`${name}: trades on free allocation without shorting`, () => {
      const s = new Session('benchmarking', 1)
      const bot = s.addBot(name as 'compliance')
      s.addPlayer('Human', 'Transport')
      s.startYear()

      const ctx = ctxFor(s, bot.id)
      // There is nothing to bid into, so the cap stage is a no-op for every archetype.
      expect(arch.auction(ctx)).toBe(false)

      s.closeCapStage()
      s.openTrade()
      for (let i = 0; i < 6; i++) arch.trade(ctx)
      const rec = s.currentYearRecord()!
      expect(openSellRemaining(rec.orders, bot.id)).toBeLessThanOrEqual(
        s.creditsHeld(bot.id) + 1e-9,
      )
    })
  }

  it('the market maker quotes both sides off its seed inventory', () => {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    // Emitters give the class a free allocation, which is what sizes the MM's target.
    s.addPlayer('Human', 'Power & Utilities')
    s.addBot('compliance')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    marketMaker.trade(ctxFor(s, mm.id, 42, warmMaker(s, mm.id)))
    const rec = s.currentYearRecord()!
    const own = rec.orders.filter((o) => o.playerId === mm.id && o.status === 'open')
    // The bug this guards: with target inventory keyed off the (zero) auction pool the
    // MM skews hard negative and never rests an ask.
    expect(own.some((o) => o.side === 'buy')).toBe(true)
    expect(own.some((o) => o.side === 'sell')).toBe(true)
  })

  it('the market maker never quotes above the agents\' ceiling', () => {
    const s = new Session('benchmarking', 1)
    const mm = s.addBot('marketMaker')
    s.addPlayer('Human', 'Power & Utilities')
    s.addBot('compliance')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    // Drive the discovered price right up to the ceiling, which is where a tight
    // benchmark puts it — an unclamped ask used to escape past it from here.
    //
    // Asserted against `priceCeiling`, not the bare fine: the fine stopped being the bound
    // when `ceilingIncludesCarry` shipped ON. What must still hold is that the maker respects
    // whatever ceiling the agents share, which is the invariant this test was always about.
    const P = s.state.config.market.penaltyRate
    const ceiling = priceCeiling(s)
    s.placeOrder('P2', 'sell', 5, P)
    s.placeOrder('P3', 'buy', 5, P)

    const mmRt = warmMaker(s, mm.id)
    for (let i = 0; i < 4; i++) marketMaker.trade(ctxFor(s, mm.id, 42, mmRt))
    const rec = s.currentYearRecord()!
    for (const o of rec.orders.filter((x) => x.playerId === mm.id)) {
      expect(o.price).toBeLessThanOrEqual(ceiling)
    }
    for (const t of rec.trades) expect(t.price).toBeLessThanOrEqual(ceiling)
  })

  it('a short compliance firm bids up toward the penalty ceiling', () => {
    const s = new Session('benchmarking', 1)
    const bot = s.addBot('compliance', 'Heavy Materials') // dear MAC → cannot self-cover
    s.addPlayer('Human', 'Transport')
    s.startYear()
    s.closeCapStage()
    s.openTrade()

    const ctx = ctxFor(s, bot.id)
    const held = s.creditsHeld(bot.id)
    const expected = expectedEmission(s.getPlayer(bot.id)!, s.state.currentYear)
    expect(expected).toBeGreaterThan(held) // structurally short, as the benchmark intends

    compliance.trade(ctx)
    const bid = s
      .currentYearRecord()!
      .orders.find((o) => o.playerId === bot.id && o.side === 'buy' && o.status === 'open')
    expect(bid).toBeDefined()
    // Its willingness to pay exceeds the stale opening anchor precisely because the
    // penalty, not the market, is the binding alternative.
    const { penaltyRate, openingReferenceFraction } = s.state.config.market
    expect(bid!.price).toBeGreaterThan(penaltyRate * openingReferenceFraction)
    expect(bid!.price).toBeLessThanOrEqual(penaltyRate)
  })
})

describe("bots' auction reference (bots.reference)", () => {
  /**
   * Plays one round per price (P1 sells P2 one tonne at it, so it is that round's closing
   * price) and opens the next round — the reference is what bots see when a round opens.
   */
  const playRounds = (s: Session, prices: number[]) => {
    s.startYear()
    for (const price of prices) {
      s.closeCapStage()
      s.openTrade()
      s.placeOrder('P1', 'sell', 1, price)
      s.placeOrder('P2', 'buy', 1, price)
      s.closeTrade()
      s.advanceYear()
    }
    return s
  }
  const twoCompanies = (over?: DeepPartial<GameConfig>) => {
    const s = new Session('grandfathering', 3, over)
    s.addPlayer('Seller', 'Power & Utilities')
    s.addPlayer('Buyer', 'Transport')
    return s
  }
  const opening = { bots: { reference: { missing: 'opening' as const } } }

  it('weighs the last three rounds 80/15/5 and adds a tenth of the last change', () => {
    const s = playRounds(twoCompanies(), [10, 20, 40])
    expect(auctionReference(s)).toBe(round1(0.8 * 40 + 0.15 * 20 + 0.05 * 10 + 0.1 * (40 - 20)))
  })

  it('opens at the opening value, then rescales the weights over the rounds it has', () => {
    const fresh = twoCompanies()
    fresh.startYear()
    expect(auctionReference(fresh)).toBe(25) // round 1: nothing has traded, as before
    // Round 2 anchors to round 1's close — not pulled toward the 25 placeholder.
    expect(auctionReference(playRounds(twoCompanies(), [60]))).toBe(60)
    // Round 3: the two weights it has, rescaled to add up to 1, plus the trend.
    expect(auctionReference(playRounds(twoCompanies(), [10, 20]))).toBe(round1((0.8 * 20 + 0.15 * 10) / 0.95 + 0.1 * (20 - 10)))
    // The other rule: missing rounds count at the opening value.
    expect(auctionReference(playRounds(twoCompanies(opening), [60]))).toBe(round1(0.8 * 60 + 0.15 * 25 + 0.05 * 25 + 0.1 * (60 - 25)))
  })

  it('is editable, and off falls back to the plain previous close', () => {
    const s = playRounds(twoCompanies({ bots: { reference: { weights: [1], trend: 0 } } }), [12, 30])
    expect(auctionReference(s)).toBe(30)
    const off = playRounds(twoCompanies({ bots: { reference: { enabled: false } } }), [12, 30])
    expect(auctionReference(off)).toBe(off.openingReference())
    expect(() => twoCompanies({ bots: { reference: { weights: [] } } })).toThrow(/bots.reference.weights/)
    expect(() => twoCompanies({ bots: { reference: { missing: 'zero' as never } } })).toThrow(/bots.reference.missing/)
  })

  it('anchors the auction only: trading, the players\' screen and the reserve keep the plain close', () => {
    // Two auctioning rounds at known closes, then look at round 3. The seller wins the whole
    // auction each round, so it always has a tonne to sell.
    const t = new Session('auctioning', 3)
    t.addPlayer('Seller', 'Power & Utilities')
    t.addPlayer('Buyer', 'Transport')
    t.startYear()
    for (const price of [20, 40]) {
      t.submitBid('P1', t.currentYearRecord()!.regulatorPool, 30)
      t.closeCapStage()
      t.openTrade()
      t.placeOrder('P1', 'sell', 1, price)
      t.placeOrder('P2', 'buy', 1, price)
      t.closeTrade()
      t.advanceYear()
    }
    expect(auctionReference(t)).toBe(round1((0.8 * 40 + 0.15 * 20) / 0.95 + 0.1 * (40 - 20)))
    expect(referencePrice(t)).toBe(t.openingReference())
    expect(t.openingReference()).toBe(40)
    expect(playerSnapshotPrev(t)).toBe(40)
  })

  it('gives the trading reference the round\'s own auction price once that clears', () => {
    const s = new Session('auctioning', 3)
    s.addPlayer('A', 'Power & Utilities')
    s.startYear()
    s.submitBid('P1', 100, 40)
    s.closeCapStage()
    expect(referencePrice(s)).toBe(s.currentYearRecord()!.auctionPrice)
  })
})

/** What the players' screen shows as the previous round's price. */
function playerSnapshotPrev(s: Session): number | null {
  return s.previousMarketPrice()
}

describe('bot auction sweeps (bots.sweep)', () => {
  const centred = { compliance: 'centred' as const }
  const auctionWithBot = (over?: DeepPartial<GameConfig>) => {
    const s = new Session('auctioning', 1, over)
    const bot = s.addBot('compliance')
    s.addPlayer('Human', 'Transport')
    s.startYear()
    return { s, bot }
  }
  const bidOf = (s: Session, id: string) => s.currentYearRecord()!.auctionBid[id]
  const avgPrice = (steps: { qty: number; price: number }[]) =>
    steps.reduce((a, st) => a + st.qty * st.price, 0) / steps.reduce((a, st) => a + st.qty, 0)
  const total = (steps: { qty: number }[]) => round1(steps.reduce((a, st) => a + st.qty, 0))

  it('centred: shares the quantity like a normal over five steps one σ apart, keeping total and average price', () => {
    const { s, bot } = auctionWithBot({ bots: { sweep: { placement: centred, skew: { compliance: 0 } } } })
    expect(trySubmitSweep(s, bot, 1000, 40)).toBe(true)
    const bid = bidOf(s, bot.id)
    // compliance σ 7.5%: 40 × (1 ± 0.075k), highest price first.
    expect(bid.steps!.map((st) => st.price)).toEqual([46, 43, 40, 37, 34])
    expect(bid.steps!.map((st) => st.qty)).toEqual([66.8, 241.7, 383, 241.7, 66.8]) // 6.7 / 24.2 / 38.3 / 24.2 / 6.7 %
    expect(bid.qty).toBe(1000)
    expect(avgPrice(bid.steps!)).toBeCloseTo(40, 6)
  })

  it('centred: leans with its skew without moving the average price', () => {
    const { s, bot } = auctionWithBot({ bots: { sweep: { placement: centred } } }) // skew +2
    trySubmitSweep(s, bot, 1000, 40)
    const steps = bidOf(s, bot.id).steps!
    expect(steps[0].qty).toBeGreaterThan(steps[4].qty) // the dearest step carries more than the cheapest
    expect(total(steps)).toBe(1000)
    expect(Math.abs(avgPrice(steps) - 40)).toBeLessThan(0.1)
  })

  it('cover first: keeps the old bid whole on top and banks 10% more on four cheaper steps', () => {
    const { s, bot } = auctionWithBot() // compliance ships 'coverFirst', bank 0.1
    trySubmitSweep(s, bot, 1000, 40)
    const steps = bidOf(s, bot.id).steps!
    expect(steps[0]).toEqual({ qty: 1000, price: 40 }) // the old single bid, untouched
    expect(steps.slice(1).map((st) => st.price)).toEqual([37, 34, 31, 28])
    expect(total(steps.slice(1))).toBeCloseTo(100, 0)
    const extras = steps.slice(1).map((st) => st.qty)
    expect(extras).toEqual([...extras].sort((a, b) => b - a)) // thinning out as the price falls
    // So at any clearing price at or below the bid, it wins at least what the single bid did.
    for (const p of [40, 35, 30, 25]) {
      const won = steps.filter((st) => st.price >= p).reduce((a, st) => a + st.qty, 0)
      expect(won).toBeGreaterThanOrEqual(1000)
    }
  })

  it('mirrors for a negative skew, and spreads evenly with the even shape', () => {
    expect(sweepWeights(5, 'normal', -2)).toEqual([...sweepWeights(5, 'normal', 2)].reverse().map((w) => expect.closeTo(w, 9)))
    expect(sweepWeights(5, 'normal', 0).reduce((a, w) => a + w, 0)).toBeCloseTo(1, 9)
    expect(bankWeights(5).reduce((a, w) => a + w, 0)).toBeCloseTo(1, 9)
    const { s, bot } = auctionWithBot({ bots: { sweep: { placement: centred, shape: 'even' } } })
    trySubmitSweep(s, bot, 100, 40)
    expect(bidOf(s, bot.id).steps!.map((st) => st.qty)).toEqual([20, 20, 20, 20, 20])
  })

  it('never bids above the bot\'s range and merges steps that land together', () => {
    const { s, bot } = auctionWithBot({ bots: { sweep: { placement: centred } } })
    trySubmitSweep(s, bot, 50, 40, [0.5, 41])
    const steps = bidOf(s, bot.id).steps!
    expect(Math.max(...steps.map((st) => st.price))).toBe(41)
    expect(steps).toHaveLength(4) // 43 and 46 both clip to 41 and merge
    expect(total(steps)).toBe(50)
  })

  it('is a single bid with one step or no spread, and refuses settings it cannot honour', () => {
    const one = auctionWithBot({ bots: { sweep: { steps: 1 } } })
    trySubmitSweep(one.s, one.bot, 30, 40)
    expect(bidOf(one.s, one.bot.id)).toEqual({ qty: 30, price: 40 })
    const flat = auctionWithBot({ bots: { sweep: { spread: { compliance: 0 } } } })
    trySubmitSweep(flat.s, flat.bot, 30, 40)
    expect(bidOf(flat.s, flat.bot.id)).toEqual({ qty: 30, price: 40 })
    expect(() => auctionWithBot({ bots: { sweep: { spread: { noise: 0.5 } } } })).toThrow(/bots.sweep.spread.noise/)
    expect(() => auctionWithBot({ bots: { sweep: { steps: 6 } } })).toThrow(/bots.sweep.steps/)
    expect(() => auctionWithBot({ bots: { sweep: { shape: 'flat' as never } } })).toThrow(/bots.sweep.shape/)
    expect(() => auctionWithBot({ bots: { sweep: { skew: { noise: 50 } } } })).toThrow(/bots.sweep.skew.noise/)
    expect(() => auctionWithBot({ bots: { sweep: { placement: { noise: 'up' as never } } } })).toThrow(/bots.sweep.placement.noise/)
    expect(() => auctionWithBot({ bots: { sweep: { bank: { compliance: 3 } } } })).toThrow(/bots.sweep.bank.compliance/)
  })
})

describe('compliance pushes its market bids by the shortfall it carried in (bots.compliance.debtPush)', () => {
  const firm = (over?: DeepPartial<GameConfig>) => {
    const s = new Session('grandfathering', 5, over)
    const bot = s.addBot('compliance')
    s.addPlayer('Human', 'Transport')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    return { s, bot }
  }

  it('scales the reservation by 1 + debtPush × carried shortfall / planned emission, capped at the ceiling', () => {
    const { s, bot } = firm()
    const rec = s.currentYearRecord()!
    rec.carriedIn[bot.id] = -500
    expect(compliance.debtPushed(s, bot.id, 40, 1000, 200)).toBe(60) // half a year's emission carried: 1.5×
    expect(compliance.debtPushed(s, bot.id, 150, 1000, 200)).toBe(200) // never past the ceiling
    rec.carriedIn[bot.id] = 120 // a surplus carried in pushes nothing
    expect(compliance.debtPushed(s, bot.id, 40, 1000, 200)).toBe(40)
    const off = firm({ bots: { compliance: { debtPush: 0 } } })
    off.s.currentYearRecord()!.carriedIn[off.bot.id] = -500
    expect(compliance.debtPushed(off.s, off.bot.id, 40, 1000, 200)).toBe(40)
    expect(() => firm({ bots: { compliance: { debtPush: -1 } } })).toThrow(/debtPush/)
  })

  it('rests a higher buy order in the market when it carried a shortfall in', () => {
    const bidOf = (debtPush: number) => {
      const { s, bot } = firm({ bots: { compliance: { debtPush } } })
      const rec = s.currentYearRecord()!
      rec.carriedIn[bot.id] = -round1(s.plannedEmission(bot.id) * 0.4)
      compliance.trade({ ...ctxFor(s, bot.id), market: buildMarketView(rec.orders, rec.trades) })
      const order = rec.orders.find((o) => o.playerId === bot.id && o.side === 'buy' && o.status === 'open')
      return order?.price ?? null
    }
    const plain = bidOf(0)
    const pushed = bidOf(1)
    expect(plain).not.toBeNull()
    expect(pushed!).toBeGreaterThan(plain!)
  })
})

describe('bots under market screening buy only what they need', () => {
  const firm = (screened: boolean) => {
    const s = new Session('auctioning', 2)
    const bot = s.addBot('compliance')
    s.addPlayer('Human', 'Transport')
    s.startYear()
    if (screened) {
      s.state.screening[bot.id] = {
        lastFlaggedYear: s.state.currentYear, flaggedRounds: 1, reasons: ['test'], status: 'watch', penalties: [],
        listedYear: s.state.currentYear, log: [], collected: 0, cleared: 0,
      }
    }
    compliance.auction(ctxFor(s, bot.id))
    return { s, bid: s.currentYearRecord()!.auctionBid[bot.id], planned: s.plannedEmission(bot.id) }
  }

  it('a screened compliance firm bids its bare need — no buffer, no banking steps', () => {
    const free = firm(false)
    const watched = firm(true)
    expect(free.bid.qty).toBeGreaterThan(watched.bid.qty)
    expect(watched.bid.qty).toBeCloseTo(watched.planned, 0) // it holds nothing at an auctioning cap stage
    expect(watched.bid.steps).toBeUndefined() // the banking steps are gone: a single bid
    expect(free.bid.steps!.length).toBeGreaterThan(1)
  })
})

describe('planner bots cover their own need and do nothing else (2026-12-31)', () => {
  /** A planner owing 200 t, between two companies that can trade with each other, at an open market. */
  const openMarket = () => {
    const s = new Session('benchmarking', 1)
    const bot = s.addBot('planner', 'Heavy Materials')
    s.addPlayer('Seller', 'Transport')
    s.addPlayer('Buyer', 'Power & Utilities')
    s.startYear()
    s.closeCapStage()
    s.openTrade()
    s.currentYearRecord()!.carriedIn[bot.id] = -200
    return { s, bot, rt: {} as BotRuntime }
  }
  /** One trade between the two others, which is what moves the round's average price. */
  const print = (s: Session, qty: number, price: number) => {
    s.placeOrder('P2', 'sell', qty, price)
    s.placeOrder('P3', 'buy', qty, price)
  }
  const tick = (s: Session, id: string, rt: BotRuntime, times = 1) => {
    let acted = false
    for (let i = 0; i < times; i++) acted = planner.trade(ctxFor(s, id, 42, rt))
    return acted
  }
  const openOrders = (s: Session, id: string) =>
    s.currentYearRecord()!.orders.filter((o) => o.playerId === id && o.status === 'open')
  const missing = (s: Session, id: string) => round1(s.plannedEmission(id) - s.creditsHeld(id))

  it('is an ordinary company: in an industry, with its history and its free credits', () => {
    const { s, bot } = openMarket()
    expect(bot).toMatchObject({ name: 'Planner-Bot 1', botType: 'planner', industry: 'Heavy Materials' })
    expect(isPureTrader(bot)).toBe(false)
    expect(s.currentYearRecord()!.freeAllocation[bot.id]).toBeGreaterThan(0)
  })

  it('bids once at the auction, for exactly what it is missing and never above the fine', () => {
    const bidAt = (openingReferenceFraction: number) => {
      const s = new Session('auctioning', 1, { market: { openingReferenceFraction } })
      const bot = s.addBot('planner')
      s.startYear()
      expect(planner.auction(ctxFor(s, bot.id))).toBe(true)
      const bid = s.currentYearRecord()!.auctionBid[bot.id]
      expect(bid.steps).toBeUndefined()
      expect(bid.qty).toBe(missing(s, bot.id))
      return bid.price
    }
    expect(bidAt(0.2)).toBeCloseTo(20 * 1.65, 5)
    expect(bidAt(0.9)).toBe(100)
  })

  it('leaves the auction and the market alone when it already holds enough', () => {
    const s = new Session('hybrid', 1)
    const bot = s.addBot('planner')
    s.addPlayer('Human', 'Transport')
    s.startYear()
    const rec = s.currentYearRecord()!
    rec.carriedIn[bot.id] = 10_000
    expect(planner.auction(ctxFor(s, bot.id))).toBe(false)
    s.closeCapStage()
    s.openTrade()
    tick(s, bot.id, {}, 12)
    // Not one sell order either: what is left over covers the next round.
    expect(rec.orders.filter((o) => o.playerId === bot.id)).toHaveLength(0)
  })

  it("waits, then asks for all of it in one order at the round's average price, not the last one", () => {
    const { s, bot, rt } = openMarket()
    print(s, 10, 20)
    print(s, 30, 40) // average 35, last trade 40
    const short = missing(s, bot.id)
    expect(short).toBeGreaterThan(s.state.config.bots.maxStep)

    tick(s, bot.id, rt, 7)
    expect(openOrders(s, bot.id)).toHaveLength(0)
    tick(s, bot.id, rt)
    expect(openOrders(s, bot.id)).toMatchObject([{ side: 'buy', qty: short, price: 38.5 }])
  })

  it('keeps that one order while nothing changes and replaces it when the average or its need does', () => {
    const { s, bot, rt } = openMarket()
    print(s, 40, 30)
    tick(s, bot.id, rt, 8)
    const [first] = openOrders(s, bot.id)
    expect(tick(s, bot.id, rt)).toBe(false)
    expect(openOrders(s, bot.id)).toEqual([first])

    // Somebody sells it part of what it wants: the rest of the same order still fits its need.
    s.placeOrder('P2', 'sell', 10, 30)
    expect(s.creditsHeld(bot.id)).toBeGreaterThan(0)
    tick(s, bot.id, rt)
    const [after] = openOrders(s, bot.id)
    expect(openOrders(s, bot.id)).toHaveLength(1)
    expect(after.remaining).toBe(missing(s, bot.id))
  })

  it('goes by the shortest market so far, within bounds', () => {
    const startsAt = (firstMarket: number) => {
      const { s, bot, rt } = openMarket()
      tick(s, bot.id, rt, firstMarket)
      s.closeTrade()
      s.advanceYear()
      s.closeCapStage()
      s.openTrade()
      s.currentYearRecord()!.carriedIn[bot.id] = -200
      let n = 0
      while (openOrders(s, bot.id).length === 0 && n < 100) {
        tick(s, bot.id, rt)
        n++
      }
      return n
    }
    expect(startsAt(20)).toBe(12)
    expect(startsAt(3)).toBe(5)
    expect(startsAt(60)).toBe(16)
  })

  it('abates once a round, by the step worth most at the average price', () => {
    const { s, bot, rt } = openMarket()
    print(s, 40, 60)
    const { abatement } = s.state.config
    const worth = (to: number) => installValue({
      step: to,
      cost: installCost(s.unabatedFor(bot, s.state.currentYear), 0, to, abatement.sectors['Heavy Materials'], s.abatementFixedCost(bot.id)),
      unabated: s.unabatedFor(bot, s.state.currentYear), price: 60, horizon: abatement.investmentHorizon,
    })
    const steps = Array.from({ length: Math.round(s.roundAbatementCeiling(bot.id) * 100) }, (_, i) => (i + 1) / 100)
    const best = Math.max(...steps.map(worth))
    tick(s, bot.id, rt, 8)
    expect(best).toBeGreaterThan(0)
    expect(worth(bot.abatementCommitted)).toBe(best)

    // Once: every further step in the same round would pay the retrofit fee again.
    const installed = bot.abatementCommitted
    print(s, 200, 100)
    tick(s, bot.id, rt, 3)
    expect(bot.abatementCommitted).toBe(installed)
  })

  it('does not abate at a price no step pays for', () => {
    const { s, bot, rt } = openMarket()
    print(s, 40, 0.5)
    tick(s, bot.id, rt, 12)
    expect(bot.abatementCommitted).toBe(0)
  })

  it('refuses a negative setting', () => {
    expect(() => resolveConfig({ bots: { planner: { coverFrom: -1 } } })).toThrow('bots.planner.coverFrom')
  })
})
