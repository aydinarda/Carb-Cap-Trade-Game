import { installCost, installValue, round1 } from '../../shared/engine'
import { forSector } from '../../shared/constants'
import {
  anchorValue,
  cancelAllOrders,
  clamp,
  ownOpenOrders,
  referencePrice,
  tryPlace,
  trySubmitBid,
} from './helpers'
import type { BotCtx } from './types'

/**
 * Planner: a real emitter that covers itself as cheaply as it can and does nothing else.
 *
 *   1. At the auction it asks once, for exactly the tonnes it is missing, at a price few will
 *      outbid. Everyone pays the clearing price, so bidding high costs it nothing by itself.
 *   2. In the market it waits, then buys what is still missing around the round's average price.
 *   3. It abates once a round: the step worth most at that average price, or none.
 *   4. It never sells. What is left over covers the next round.
 *
 * It needs no stock and takes no view on prices, which is also what keeps it off the screening
 * list. It is a strong opponent: measured, it finishes ahead of nine in ten of a normal class.
 */

/** Covering never starts before this tick, nor later than that one, however long the markets were. */
const COVER_TICKS: [number, number] = [5, 16]

const missing = ({ session, bot }: BotCtx) =>
  round1(session.plannedEmission(bot.id) - session.creditsHeld(bot.id))

export function auction(ctx: BotCtx): boolean {
  const { session, bot } = ctx
  const { market, bots } = session.state.config
  const price = Math.min(market.penaltyRate, session.openingReference() * bots.planner.bidAt)
  return trySubmitBid(session, bot.id, missing(ctx), price)
}

export function trade(ctx: BotCtx): boolean {
  const { session, bot, rt } = ctx
  const record = session.currentYearRecord()
  if (!record) return false
  const { market, bots } = session.state.config
  if (!coveringTime(ctx, record.year)) return false

  // The round's average, not the last trade: one small trade can move the last price, and the
  // tick this bot buys on would be the moment to do it.
  const average = anchorValue(ctx.market, referencePrice(session))
  const abated = abate(ctx, record.year, average)

  const short = missing(ctx)
  // Above the fine too: a tonne it leaves uncovered is fined and still owed.
  const price = round1(Math.min(2 * market.penaltyRate, average * bots.planner.coverAt))
  const [resting] = ownOpenOrders(record, bot.id)
  if (resting && resting.price === price && resting.remaining === short) return abated
  const cancelled = cancelAllOrders(session, record, bot.id)
  // In one order: it starts late, so it has no time to work in `bots.maxStep` lots.
  const placed = short > 0 && tryPlace(session, bot.id, 'buy', short, price, Infinity)
  return abated || cancelled || placed
}

/**
 * Whether it is late enough in this market to act. The host closes the market by hand, so nobody
 * knows how long it will stay open: the bot goes by the shortest one so far.
 */
function coveringTime({ session, rt }: BotCtx, year: number): boolean {
  const { firstCoverTick, coverFrom } = session.state.config.bots.planner
  if (rt.tradeTicksYear !== year) {
    if (rt.tradeTicks) rt.shortestMarket = Math.min(rt.shortestMarket ?? Infinity, rt.tradeTicks)
    rt.tradeTicksYear = year
    rt.tradeTicks = 0
  }
  rt.tradeTicks = (rt.tradeTicks ?? 0) + 1
  const from = rt.shortestMarket === undefined ? firstCoverTick : clamp(rt.shortestMarket * coverFrom, ...COVER_TICKS)
  return rt.tradeTicks >= from
}

/**
 * Installs, once a round, the step worth most over the horizon the leaderboard scores investments
 * by. `planInstall`, which the firm bots use, stops where one round's savings pay for the last
 * tonne; this goes on for as long as the whole horizon's savings do.
 */
function abate({ session, bot, rt }: BotCtx, year: number, price: number): boolean {
  if (rt.lastInvestYear === year) return false
  rt.lastInvestYear = year
  const cfg = session.state.config.abatement
  const spec = forSector(cfg.sectors, bot.industry)
  if (!spec) return false
  const unabated = session.unabatedFor(bot, year)
  const fixedCost = session.abatementFixedCost(bot.id)
  const costFactor = session.installCostFactor(year)
  const from = bot.abatementCommitted
  let target = from
  let most = 0
  for (let pct = Math.round(from * 100) + 1; pct <= Math.round(session.roundAbatementCeiling(bot.id, year) * 100); pct++) {
    const to = pct / 100
    const cost = installCost(unabated, from, to, spec, fixedCost) * costFactor
    const value = installValue({ step: to - from, cost, unabated, price, horizon: cfg.investmentHorizon })
    if (value > most) {
      target = to
      most = value
    }
  }
  if (target === from) return false
  session.setAbatement(bot.id, target)
  return true
}
