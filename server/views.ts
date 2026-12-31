import type { GameConfig } from '../shared/config'
import { INDUSTRY_NAMES, forSector, type Industry } from '../shared/constants'
import {
  benchmarkFor,
  buildMarketView,
  expectedEmission,
  isPureTrader,
  tradedNet,
  tradedNetAll,
  windowSum,
} from '../shared/engine'
import { gameChart, liveChart } from '../shared/engine/priceBars'
import type { StockBook } from '../shared/engine/screening'
import type {
  BorrowView,
  InvestigationNotice,
  ScreeningNotice,
  ScreeningRow,
  ClassAggregate,
  HostConfigView,
  HostSnapshot,
  IndustryBreakdownRow,
  LeaderboardRow,
  MarketView,
  MyOrder,
  Order,
  PlayerHistoryYear,
  PlayerSnapshot,
  PriceChartView,
  PublicPlayerInfo,
  ReferendumView,
} from '../shared/types'
import { listModels } from './rl/models'
import type { Session } from './session'

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/**
 * Sector averages derived from the config actually in force — the midpoint of each
 * generation range. Derived rather than imported so a scenario that widens a sector's
 * range still gets a truthful "% below average" hint.
 */
function sectorAverages(config: GameConfig): Record<Industry, number> {
  return Object.fromEntries(
    INDUSTRY_NAMES.map((i) => {
      const { low, high } = config.emissions.industries[i]
      return [i, (low + high) / 2]
    }),
  ) as Record<Industry, number>
}

/** A company's borrowing this year; null when the session has it off or the company cannot borrow. */
function borrowView(
  session: Session,
  player: Session['state']['players'][number],
  record: Session['state']['years'][number] | null | undefined,
): BorrowView | null {
  if (!session.borrowingEnabled || !record || isPureTrader(player)) return null
  // Decided only when next year opens (`Session.resolveBorrowing`); until then the room is an
  // estimate and a settled shortfall is pending.
  const decided = record.borrowed?.[player.id]
  const pending = record.borrowPending?.[player.id]
  const room = decided !== undefined ? null : session.borrowRooms()[player.id]
  const prev = session.state.years[record.year - 1]
  const fined = prev?.borrowFined?.[player.id]
  return {
    basis: session.borrowBasis,
    optIn: session.borrowOptedIn(player.id),
    room: room === undefined || room === null || room === Infinity ? null : room,
    pending: pending ? pending.short : null,
    borrowed: decided ?? null,
    lastYear:
      fined === undefined
        ? null
        : { borrowed: prev?.borrowed?.[player.id] ?? 0, fined, fine: record.carriedPenalty?.[player.id] ?? 0 },
  }
}

/** The one-round screen's notice, which the RL agents observe; null when the company is not flagged by it. */
function screeningNotice(session: Session, playerId: string): ScreeningNotice | null {
  if (!session.isUnderScreening(playerId)) return null
  const entry = session.state.screening[playerId]
  return {
    reasons: entry.reasons,
    penalized: round1(entry.penalties.reduce((a, x) => a + x.qty, 0)),
    keepMultiple: session.state.config.screening.keepMultiple,
    charged: round1(entry.penalties.reduce((a, x) => a + (x.charged ?? 0), 0)),
  }
}

/**
 * What the company's own screen tells it: that it is under investigation, from the moment the
 * instructor's list shows it yellow or red (or the one-round screen flags it) and not only at the
 * round's close, and what a penalty took. Null when there is nothing to tell.
 *
 * A company the instructor cleared is not told it is under investigation, whatever its colour.
 */
function investigationNotice(
  session: Session,
  player: Session['state']['players'][number],
  books: Record<string, StockBook> | null,
): InvestigationNotice | null {
  if (!books || isPureTrader(player)) return null
  const { state } = session
  const cfg = state.config.screening
  const entry = state.screening[player.id]
  const book = books[player.id]
  // Nearly every company, on every flush: never listed, no stock bought above its need, no profit from it.
  if (!entry && !(book && (book.excess > 0 || book.realized > 0))) return null
  const flagged = session.isUnderScreening(player.id)
  const signals = session.screeningSignals(player.id, books)
  const closed = state.phase === 'ended' || entry?.status === 'cleared'
  const level = closed ? null : signals.color !== 'none' ? signals.color : flagged ? 'yellow' : null
  const penalties = entry?.penalties ?? []
  if (level === null && penalties.length === 0) return null
  const settled = state.phase === 'yearSummary' || state.phase === 'ended'
  const last = penalties.at(-1)
  const profit = session.screeningOpenProfit(player.id, books)
  return {
    level,
    held: session.creditsHeld(player.id),
    need: session.plannedEmission(player.id),
    limit: cfg.keepMultiple,
    over: settled ? 0 : session.screeningTakeable(player.id),
    stockpiling: signals.excessRatio > 0 && signals.excessRatio >= cfg.yellowExcess,
    profit: round1(profit),
    charge: profit > 0.5 ? round1(profit * (1 + cfg.fineMultiple)) : 0,
    fineMultiple: cfg.fineMultiple,
    reasons: flagged ? entry.reasons : [],
    penalties: penalties.length,
    takenTotal: round1(penalties.reduce((a, x) => a + x.qty, 0)),
    chargedTotal: round1(penalties.reduce((a, x) => a + (x.charged ?? 0), 0)),
    latest:
      last && state.currentYear - last.year < cfg.holdRounds
        ? { qty: last.qty, price: last.price, profit: last.profit ?? 0, charged: last.charged ?? 0 }
        : null,
  }
}

/**
 * The instructor's screening table: every emitter, listed or not, coloured by the stock ledger —
 * red first, then yellow, then the rest; within a colour, the biggest charge first. Host only.
 */
function screeningRows(session: Session): ScreeningRow[] {
  const cfg = session.state.config.screening
  if (!cfg.enabled || session.state.phase === 'lobby') return []
  const books = session.stockBooksNow()
  const rank = { red: 0, yellow: 1, none: 2 } as const
  const rows: ScreeningRow[] = []
  for (const p of session.state.players) {
    if (isPureTrader(p)) continue
    const entry = session.state.screening[p.id]
    const signals = session.screeningSignals(p.id, books)
    const book = books[p.id]
    const openProfit = session.screeningOpenProfit(p.id, books)
    const listed = !!entry
    const collectable = listed || signals.color !== 'none'
    rows.push({
      id: p.id,
      name: p.name,
      kind: p.botType ?? (p.agentModel ? 'RL agent' : 'student'),
      color: signals.color,
      listed,
      status: entry?.status ?? null,
      active: session.isUnderScreening(p.id),
      lastFlaggedYear: entry?.lastFlaggedYear ?? null,
      flaggedRounds: entry?.flaggedRounds ?? 0,
      listedYear: entry?.listedYear ?? null,
      reasons: [...(entry && session.isUnderScreening(p.id) ? entry.reasons : []), ...signals.reasons],
      planned: round1(session.plannedEmission(p.id)),
      held: round1(session.creditsHeld(p.id)),
      excess: round1(book?.excess ?? 0),
      excessRatio: Math.round(signals.excessRatio * 100) / 100,
      avgCost: book && book.excess > 0 ? round1(book.cost / book.excess) : null,
      openProfit: round1(openProfit),
      profitPerTonne: round1(signals.profitPerTonne),
      charge: openProfit > 0.5 ? round1(openProfit * (1 + cfg.fineMultiple)) : 0,
      takeable: collectable && session.state.phase === 'trade' ? session.screeningTakeable(p.id) : 0,
      penalized: round1(entry?.penalties.reduce((a, x) => a + x.qty, 0) ?? 0),
      charged: round1(entry?.penalties.reduce((a, x) => a + (x.charged ?? 0), 0) ?? 0),
      log: entry ? [...entry.log].reverse().slice(0, 6) : [],
    })
  }
  return rows.sort(
    (a, b) => rank[a.color] - rank[b.color] || Number(b.listed) - Number(a.listed) || b.charge - a.charge || b.excessRatio - a.excessRatio || a.id.localeCompare(b.id),
  )
}

/** The slice of the config the host panel renders. See HostConfigView for why it is narrow. */
function hostConfigView(config: GameConfig): HostConfigView {
  return {
    penaltyRate: config.market.penaltyRate,
    borrowingEnabled: config.market.borrowing.enabled,
    borrowLimitFrac: config.market.borrowing.limitFrac,
    screeningEnabled: config.screening.enabled,
    openingReferenceFraction: config.market.openingReferenceFraction,
    freeCreditRatio: config.allocation.freeCreditRatio,
    applyLRFToGrandfathering: config.allocation.applyLRFToGrandfathering,
    marketMakerInvFrac: config.bots.marketMaker.invFrac,
    ceilingIncludesCarry: config.bots.fixes.ceilingIncludesCarry,
    auctionCapRatio: config.allocation.auctionCapRatio,
    capReductionFactor: config.allocation.capReductionFactor,
    benchmark: { ...config.allocation.benchmark },
    hybridFreeShare: { ...config.allocation.hybridFreeShare },
    sectorAverage: sectorAverages(config),
    abatement: { ...config.abatement.sectors },
    abatementLifetimeCap: config.abatement.lifetimeCap,
    abatementFixedCost: config.abatement.fixedCostPerTonneBaseline,
    subsidyLeadRounds: config.abatement.subsidy.leadRounds,
    subsidyDiscount: config.abatement.subsidy.discount,
    techLifetimeCap: config.abatement.tech.lifetimeCap,
    techLeadRounds: config.abatement.tech.leadRounds,
    energyCrisisMagnitude: config.emissions.energyCrisis.magnitude,
    rateCutRounds: config.emissions.rateCut.rounds,
    rateCutInvestmentDiscount: config.emissions.rateCut.investmentDiscount,
    rateCutDemandIncrease: config.emissions.rateCut.demandIncrease,
    nuclearMagnitude: config.emissions.nuclear.magnitude,
    nuclearSectorMagnitude: { ...config.emissions.nuclear.sectorMagnitude },
    nuclearLeadRounds: config.emissions.nuclear.leadRounds,
    freeCutFactor: config.allocation.freeCut.factor,
    freeCutLeadRounds: config.allocation.freeCut.leadRounds,
    referendumBorrowLimitFrac: config.market.referendum.borrowLimitFrac,
    referendumChatSeconds: config.market.referendum.chatSeconds,
    referendumVoteSeconds: config.market.referendum.voteSeconds,
    reserveEnabled: config.allocation.reserve.enabled,
    reserveSteps: config.allocation.reserve.steps.map((s) => ({ ...s })),
  }
}

/**
 * The referendum as a screen shows it. A player sees the chat, its own vote and, once closed,
 * the result; the host also sees the count while the vote is open. Time left is computed here,
 * from the server's clock, and the screen runs its bar down from it.
 */
export function referendumView(session: Session, viewer: string | null, now = Date.now()): ReferendumView | null {
  const r = session.state.referendum
  if (!r) return null
  const view: ReferendumView = {
    id: r.id,
    year: r.year,
    proposal: { ...r.proposal },
    stage: r.stage,
    chatSeconds: r.chatSeconds,
    voteSeconds: r.voteSeconds,
    remainingMs: r.stageEndsAt === null ? null : Math.max(0, r.stageEndsAt - now),
    chat: r.chat.map((m) => ({ ...m })),
    result: r.result ? { ...r.result } : null,
    appliesFrom: r.appliesFrom,
  }
  if (viewer === null) {
    const voters = session.referendumVoters()
    const votes = voters.map((id) => r.votes[id])
    view.live = {
      yes: votes.filter((v) => v === 'yes').length,
      no: votes.filter((v) => v === 'no').length,
      eligible: voters.length,
    }
  } else {
    view.myVote = r.votes[viewer] ?? null
    view.canVote = session.referendumVoters().includes(viewer)
  }
  return view
}

function publicRoster(session: Session): PublicPlayerInfo[] {
  return session.state.players.map((p) => ({
    id: p.id,
    name: p.name,
    industry: p.industry,
    connected: p.connected,
    isBot: p.isBot,
    botType: p.botType,
  }))
}

function leaderboard(session: Session): LeaderboardRow[] {
  const { baselineYear } = session.state.config.emissions
  const { investmentWeight, pointsScale } = session.state.config.scoring

  /**
   * The two gaps, both in euros per tonne of baseline emission so they can be added.
   *
   * Dividing by the baseline is what makes the table size-neutral: a Power & Utilities
   * company moves ten times the tonnes a Transport one does, and without this the ranking
   * would be a list of who drew the big sectors.
   */
  const gaps = (p: Session['state']['players'][number]) => {
    const baseline = p.emissions[baselineYear] ?? 0
    const per = (value: number) => (baseline > 0 ? round1(value / baseline) : round1(value))
    // NOT clamped at 0. The optimum is only a minimum against the prices of a single year,
    // and a company that buys cheaply in one round and sells into a dearer one genuinely
    // beats it — clamping hid that, handing an identical 100 to everyone at or above the
    // bar and compressing the whole top of the table. A negative trading gap now means what
    // it says: you did better than the benchmark, and the points go above 100.
    //
    // `decisionScore`, not `score`: the money is scored with the emission draw removed, so
    // the ranking measures the cover decision rather than the dice. See Player.decisionScore.
    return {
      tradingGap: per(p.decisionScore - p.optimalScore),
      // The investment gap IS clamped: `investmentGap` already returns 0 for beating the
      // payback rule, so a negative value here could only be rounding.
      investmentGap: Math.max(0, per(p.investmentGapTotal)),
    }
  }
  const combined = (p: Session['state']['players'][number]) => {
    const { tradingGap, investmentGap } = gaps(p)
    return round1(tradingGap + investmentWeight * investmentGap)
  }

  // Emitters ranked on points; pure-trader bots have neither a baseline nor emissions to
  // abate, so they keep raw P&L and are pushed to the end rather than being given a grade
  // that would mean something different from everyone else's.
  const metric = (p: Session['state']['players'][number]) =>
    isPureTrader(p) ? round1(p.score) : combined(p)

  return [...session.state.players]
    .sort((a, b) => {
      const ta = isPureTrader(a)
      const tb = isPureTrader(b)
      if (ta !== tb) return ta ? 1 : -1
      // Both metrics are "lower is better" — the gap directly, P&L because it is a cost.
      return metric(a) - metric(b)
    })
    .map((p) => {
      const { tradingGap, investmentGap } = gaps(p)
      return {
        id: p.id,
        name: p.name,
        industry: p.industry,
        score: p.score,
        points: isPureTrader(p)
          ? null
          : round1(100 * Math.exp(-combined(p) / Math.max(1e-9, pointsScale))),
        tradingGap,
        investmentGap,
        normalizedScore: metric(p),
        isBot: p.isBot,
        botType: p.botType,
      }
    })
}

function classAggregate(session: Session): ClassAggregate {
  const { state } = session
  const record = session.currentYearRecord()
  const players = state.players

  const totalBaseline = round1(
    players.reduce((s, p) => s + (p.emissions[state.config.emissions.baselineYear] ?? 0), 0),
  )

  const sum = (values: Record<string, number>) =>
    round1(Object.values(values).reduce((a, b) => a + b, 0))

  const hasRealized = record !== null && Object.keys(record.realized).length > 0

  const industryBreakdown: IndustryBreakdownRow[] = INDUSTRY_NAMES.map((industry) => {
    const members = players.filter((p) => p.industry === industry)
    return {
      industry,
      players: members.length,
      allocated: round1(
        members.reduce((s, p) => s + (record?.freeAllocation[p.id] ?? 0), 0),
      ),
      realized: hasRealized
        ? round1(members.reduce((s, p) => s + (record!.realized[p.id] ?? 0), 0))
        : null,
    }
  })

  const yearHistory = Object.values(state.years)
    .filter((y) => Object.keys(y.realized).length > 0)
    .sort((a, b) => a.year - b.year)
    .map((y) => ({
      year: y.year,
      totalRealized: sum(y.realized),
      // The cap actually in force that year: everything issued, free or sold. Taken
      // per-year rather than from state.freeCreditLimit, which is computed once and
      // so would draw a flat line under a tightening benchmark or auction supply.
      cap: round1(sum(y.freeAllocation) + y.regulatorPool + y.reserveReleased),
    }))

  const settlement = record?.settlement
  // Only a mechanism with a primary auction has a cap-stage input (sealed bids);
  // the free-allocation modes just issue credits.
  const auctioning = session.usesAuction
  const capDemand =
    record && auctioning
      ? round1(Object.values(record.auctionBid).reduce((a, b) => a + b.qty, 0))
      : null
  const capSubmitted = record && auctioning ? Object.keys(record.auctionBid).length : 0

  return {
    totalBaselineEmissions: totalBaseline,
    totalFreeAllocation: record ? sum(record.freeAllocation) : null,
    totalRegulatorRequests: capDemand,
    submittedCount: capSubmitted,
    // What the class must actually cover this year — capacity that came online this year
    // has already taken its cut. `expectedEmission` would over-state it for everyone who
    // invested last year, which is exactly the number scarcity is judged by.
    totalExpected: record
      ? round1(players.reduce((s, p) => s + session.plannedFor(p, state.currentYear), 0))
      : null,
    totalRealized: hasRealized ? sum(record!.realized) : null,
    totalCostThisYear: settlement
      ? round1(Object.values(settlement).reduce((s, x) => s + x.yearCost, 0))
      : null,
    industryBreakdown,
    yearHistory,
    reservePot: record?.reservePot ?? 0,
    reserveReleased: record?.reserveReleased ?? 0,
  }
}

/**
 * The class-wide parts of a player snapshot: identical for every player at one moment.
 *
 * A broadcast builds them ONCE and hands them to every player's snapshot (`Broadcaster.flush`).
 * Each of them walks the whole class or the whole year's tape, so building them per player made
 * one flush quadratic in class size: measured 2026-11-17 at 100 students + 60 bots and agents,
 * 10.9 ms to build a flush locally, which a 0.1-CPU host cannot keep up with.
 *
 * Only for objects that are serialised straight away and never mutated: the snapshots of one
 * flush share these references.
 */
export interface SharedPlayerView {
  roster: PublicPlayerInfo[]
  market: MarketView | null
  classAggregate: ClassAggregate | null
  leaderboard: LeaderboardRow[] | null
  prevMarketPrice: number | null
  referencePrice: number
  priceChart: PriceChartView | null
  /** This round's orders by company, in one pass over the book. Empty outside the trade stage. */
  ordersByPlayer: Map<string, Order[]>
  /** The screening's stock ledger as it stands now; null while there is no screening. */
  stockBooks: Record<string, StockBook> | null
}

/** How many filled or cancelled orders a company's screen keeps listing. Open ones are all sent. */
const MAX_CLOSED_ORDERS = 20

function groupByPlayer(orders: Order[]): Map<string, Order[]> {
  const out = new Map<string, Order[]>()
  for (const o of orders) {
    const own = out.get(o.playerId)
    if (own) own.push(o)
    else out.set(o.playerId, [o])
  }
  return out
}

/** Newest first: every open order, and the last MAX_CLOSED_ORDERS that are not. */
function ownOrders(orders: Order[]): MyOrder[] {
  const out: MyOrder[] = []
  let closed = 0
  for (let i = orders.length - 1; i >= 0; i--) {
    const { playerId: _, ...order } = orders[i]
    if (order.status !== 'open' && ++closed > MAX_CLOSED_ORDERS) continue
    out.push(order)
  }
  return out
}

export function sharedPlayerView(session: Session): SharedPlayerView {
  const { state } = session
  const record = session.currentYearRecord()
  const settled = state.phase === 'yearSummary' || state.phase === 'ended'
  return {
    roster: publicRoster(session),
    market:
      record && (state.phase === 'trade' || settled)
        ? buildMarketView(record.orders, record.trades)
        : null,
    classAggregate: state.phase === 'lobby' ? null : classAggregate(session),
    leaderboard: settled ? leaderboard(session) : null,
    prevMarketPrice: session.previousMarketPrice(),
    referencePrice: session.openingReference(),
    priceChart:
      state.phase === 'trade'
        ? liveChart(session.priceBars)
        : state.phase === 'ended'
          ? gameChart(session.priceBars)
          : null,
    ordersByPlayer: groupByPlayer(record && state.phase === 'trade' ? record.orders : []),
    stockBooks: state.config.screening.enabled && state.phase !== 'lobby' ? session.stockBooksNow() : null,
  }
}

export function playerSnapshot(
  session: Session,
  playerId: string,
  shared: SharedPlayerView = sharedPlayerView(session),
): PlayerSnapshot {
  const { state } = session
  const player = session.getPlayer(playerId)
  if (!player) throw new Error(`Unknown player ${playerId}`)
  const record = session.currentYearRecord()

  // Realized emissions and aggregates only become visible from the reveal phase on
  const revealed =
    state.phase === 'reveal' ||
    state.phase === 'trade' ||
    state.phase === 'yearSummary' ||
    state.phase === 'ended'
  const settled = state.phase === 'yearSummary' || state.phase === 'ended'

  return {
    role: 'player',
    roomCode: state.roomCode,
    capMode: state.capMode,
    phase: state.phase,
    currentYear: state.currentYear,
    playerCount: state.players.length,
    roster: shared.roster,
    abatement: forSector(state.config.abatement.sectors, player.industry) ?? null,
    // Per company, not per class: a breakthrough may be held by some and not others.
    abatementLifetimeCap: session.lifetimeCapFor(player.id),
    // What the slider may reach THIS round. Sent alongside the lifetime cap rather than
    // instead of it: the player needs to see both to understand that the budget is still
    // there and only the pace is limited.
    abatementRoundCeiling: session.roundAbatementCeiling(player.id),
    penaltyRate: state.config.market.penaltyRate,
    usesAuction: session.usesAuction,
    subsidy: state.subsidy,
    // Class-wide, so every player gets the same window — that symmetry is the event's whole
    // claim to being a shock rather than a dice roll.
    energyCrisis: state.energyCrisis,
    // Rebuilt field by field, NOT spread. This is the one place the rate cut's secrecy is
    // actually enforced: `{ ...state.rateCut }` would put both magnitudes on the wire, where
    // anyone with a devtools console could read the mechanics the class is meant to infer.
    // `RateCutNotice` makes the omission a type error rather than a thing to remember.
    rateCut: state.rateCut
      ? {
          announcedIn: state.rateCut.announcedIn,
          fromYear: state.rateCut.fromYear,
          toYear: state.rateCut.toYear,
        }
      : null,
    nuclearClosure: state.nuclearClosure,
    freeAllocationCut: state.freeAllocationCut,
    borrowLimitRule: state.borrowLimitRule,
    referendum: referendumView(session, playerId),
    // Every discount in force, composed into the one number the preview may multiply by —
    // which is also how a covert discount reaches the client without its magnitude doing so.
    abatementCostFactor: session.installCostFactor(state.currentYear),
    // The one that applies to this company — the deepest, if it somehow holds several.
    techUnlock:
      session
        .techUnlocksFor(player.id, state.currentYear)
        .slice()
        .sort((a, b) => b.lifetimeCap - a.lifetimeCap)[0] ?? null,
    freeAllocationBasis: session.freeAllocationBasis,
    auctionSupply: session.usesAuction ? (record?.regulatorPool ?? 0) : 0,
    auctionPrice: record?.auctionPrice ?? null,
    auctionResultMs: session.auctionResultMs(),
    // What this player's sector benchmark is worth this year, and the sector average it is
    // set against — the two numbers the benchmark cap-stage panels explain. Gated on what
    // the mechanism says its free allocation is DERIVED from, not on the mode name, so a
    // combined regime inherits the panel without this file learning a fourth name.
    sectorBenchmark:
      session.freeAllocationBasis === 'benchmark'
        ? benchmarkFor(player, state.currentYear, state.config)
        : null,
    sectorAverage:
      session.freeAllocationBasis === 'benchmark'
        ? (forSector(sectorAverages(state.config), player.industry) ?? null)
        : null,
    prevMarketPrice: shared.prevMarketPrice,
    referencePrice: shared.referencePrice,
    priceChart: shared.priceChart,
    market: shared.market,
    classAggregate: shared.classAggregate,
    leaderboard: shared.leaderboard,
    you: {
      id: player.id,
      name: player.name,
      industry: player.industry,
      emissions: player.emissions,
      score: player.score,
      freeAllocation: record?.freeAllocation[player.id] ?? null,
      auctionBid: record?.auctionBid[player.id] ?? null,
      borrow: borrowView(session, player, record),
      screening: screeningNotice(session, player.id),
      investigation: investigationNotice(session, player, shared.stockBooks),
      auctionAward:
        record && record.auctionPrice !== null
          ? (record.regulatorGranted[player.id] ?? 0)
          : null,
      myTrades: record
        ? [...record.trades.filter((t) => t.buyerId === player.id || t.sellerId === player.id)].reverse()
        : [],
      myOrders: ownOrders(shared.ordersByPlayer.get(player.id) ?? []),
      abatementInForce: record?.abatement[player.id] ?? null,
      abatementCommitted: player.abatementCommitted,
      unabatedExpected: session.unabatedEmission(player.id),
      abatementFixedCost: session.abatementFixedCost(player.id),
      banked: record ? round1(record.carriedIn[player.id] ?? 0) : null,
      creditsHeld: record && revealed ? session.creditsHeld(player.id) : null,
      plannedEmission: session.plannedEmission(player.id),
      expectedEmission: record ? expectedEmission(player, state.currentYear) : null,
      realized: settled ? (record?.realized[player.id] ?? null) : null,
      netPosition: record?.netPosition[player.id] ?? null,
      settlement: record?.settlement?.[player.id] ?? null,
    },
  }
}

/**
 * Completed years, keyed by session then year. A year strictly before `currentYear` is
 * frozen — nothing in Session writes back into a past YearRecord, and `expectedEmission`
 * only ever looks *backwards*, so a later year's realization cannot change an earlier row.
 *
 * A WeakMap so the memo dies with the session; no sweep hook to keep in sync.
 */
const historyMemo = new WeakMap<Session, Map<number, Record<string, PlayerHistoryYear>>>()

/** Every player's row for one year, in a single pass over that year's tape. */
function historyRowsForYear(
  session: Session,
  y: Session['state']['years'][number],
): Record<string, PlayerHistoryYear> {
  // One pass for the whole class rather than one pass per player: this is what made the
  // host snapshot quadratic in class size.
  const traded = tradedNetAll(y.trades)
  const rows: Record<string, PlayerHistoryYear> = {}
  for (const p of session.state.players) {
    const free = round1(y.freeAllocation[p.id] ?? 0)
    const granted = round1(y.regulatorGranted[p.id] ?? 0)
    const carriedIn = round1(y.carriedIn[p.id] ?? 0)
    const net = traded[p.id] ?? 0
    rows[p.id] = {
      year: y.year,
      expected: round1(expectedEmission(p, y.year)),
      realized: y.realized[p.id] ?? null,
      free,
      regulatorGranted: granted,
      traded: net,
      abatement: round1(y.abatement[p.id] ?? 0),
      banked: carriedIn,
      creditsHeld: round1(free + granted + carriedIn + net),
      netPosition: y.netPosition[p.id] ?? null,
      settlement: y.settlement?.[p.id] ?? null,
      optimalCost: y.optimalCost?.[p.id] ?? null,
      investmentGap: y.investmentGap?.[p.id] ?? null,
      decisionCost: y.decisionCost?.[p.id] ?? null,
    }
  }
  return rows
}

export function buildPlayerHistory(session: Session): Record<string, PlayerHistoryYear[]> {
  const { state } = session
  let memo = historyMemo.get(session)
  if (!memo) {
    memo = new Map()
    historyMemo.set(session, memo)
  }

  // Hoisted: this used to be re-sorted on every call.
  const years = Object.values(state.years).sort((a, b) => a.year - b.year)
  const byYear = years.map((y) => {
    const frozen = y.year < state.currentYear
    const hit = frozen ? memo.get(y.year) : undefined
    // A cached year predating a roster change would be missing that player; recompute
    // rather than silently dropping a row.
    if (hit && state.players.every((p) => hit[p.id] !== undefined)) return hit
    const rows = historyRowsForYear(session, y)
    if (frozen) memo.set(y.year, rows)
    return rows
  })

  const history: Record<string, PlayerHistoryYear[]> = {}
  for (const p of state.players) {
    history[p.id] = byYear.map((rows) => rows[p.id])
  }
  return history
}

export function hostSnapshot(session: Session): HostSnapshot {
  const { state } = session
  const record = session.currentYearRecord()

  return {
    role: 'host',
    roomCode: state.roomCode,
    capMode: state.capMode,
    phase: state.phase,
    currentYear: state.currentYear,
    screening: screeningRows(session),
    regulatorPool: record?.regulatorPool ?? null,
    config: hostConfigView(state.config),
    classAggregate: classAggregate(session),
    leaderboard: leaderboard(session),
    usesAuction: session.usesAuction,
    subsidy: state.subsidy,
    techUnlocks: state.techUnlocks,
    energyCrisis: state.energyCrisis,
    // The host, and only the host, sees the rate cut's two arms.
    rateCut: state.rateCut,
    nuclearClosure: state.nuclearClosure,
    freeAllocationCut: state.freeAllocationCut,
    borrowLimitRule: state.borrowLimitRule,
    referendum: referendumView(session, null),
    shockLandsIn: session.nextShockRound(),
    auctionPrice: record?.auctionPrice ?? null,
    auctionResultMs: session.auctionResultMs(),
    prevMarketPrice: session.previousMarketPrice(),
    priceChart: state.phase === 'trade' ? liveChart(session.priceBars) : gameChart(session.priceBars),
    market: record ? buildMarketView(record.orders, record.trades) : null,
    playerHistory: buildPlayerHistory(session),
    rlModels: state.phase === 'lobby' || state.phase === 'yearSummary' ? listModels() : [],
    players: state.players.map((p) => ({
      id: p.id,
      name: p.name,
      industry: p.industry,
      connected: p.connected,
      isBot: p.isBot,
      botType: p.botType,
      agentModel: p.agentModel,
      score: p.score,
      baselineEmission: p.emissions[state.config.emissions.baselineYear] ?? 0,
      windowSum: round1(windowSum(p, state.currentYear, state.config.emissions.historyWindow)),
      freeAllocation: record?.freeAllocation[p.id] ?? null,
      regulatorGranted:
        record && Object.keys(record.regulatorGranted).length > 0
          ? (record.regulatorGranted[p.id] ?? 0)
          : null,
      traded: record ? tradedNet(record.trades, p.id) : null,
      abatement: record?.abatement[p.id] ?? null,
      banked: record ? round1(record.carriedIn[p.id] ?? 0) : null,
      creditsHeld: record ? session.creditsHeld(p.id) : null,
      expectedEmission: session.plannedFor(p, state.currentYear),
      realized: record?.realized[p.id] ?? null,
      netPosition: record?.netPosition[p.id] ?? null,
      settlement: record?.settlement?.[p.id] ?? null,
    })),
  }
}
