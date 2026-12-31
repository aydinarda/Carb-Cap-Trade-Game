import { customAlphabet, nanoid } from 'nanoid'
import { resolveConfig, type DeepPartial, type GameConfig } from '../shared/config'
import {
  INDUSTRY_NAMES,
  MARKET_MAKER_SECTOR,
  NOISE_SECTOR,
  RESERVE_ID,
  SCREENING_ID,
  forSector,
  isIndustry,
  type Industry,
  type Sector,
} from '../shared/constants'
import {
  buildMarketView,
  vwapOfLast,
  cancelOrder,
  canVote,
  CAP_MECHANISMS,
  clearAuction,
  MAX_SWEEP_STEPS,
  computeNetPositions,
  createRng,
  expectedEmission,
  generateHistoryForIndustry,
  incrementalFraction,
  installCost,
  isPureTrader,
  matchOrder,
  meanOfLast,
  openSellRemaining,
  investmentGap,
  optimalYearCost,
  plannedOpenLadder,
  plannedRecurring,
  plannedRelease,
  reserveBase,
  reservePot,
  realizeYear,
  round1,
  ruleVote,
  settleYear,
  tally,
  tradedCash,
  tradedNet,
  unabatedFrom,
  voteDraw,
  type Rng,
} from '../shared/engine'
import { addPrice, PRICE_BAR_MS } from '../shared/engine/priceBars'
import { EMPTY_BOOK, replayStockYear, screenRound, stockSignals, type StockBook } from '../shared/engine/screening'
import type {
  BotType,
  CapMode,
  EnergyCrisis,
  FreeAllocationCut,
  GameState,
  NuclearClosure,
  RateCut,
  Referendum,
  VoteChoice,
  TechUnlock,
  Order,
  OrderSide,
  Player,
  PriceBar,
  PlayerProfile,
  ScreeningEntry,
  YearRecord,
} from '../shared/types'

const BOT_LABELS: Record<BotType, string> = {
  compliance: 'Firm-Bot',
  planner: 'Planner-Bot',
  marketMaker: 'MM-Bot',
  speculator: 'Spec-Bot',
  noise: 'Noise-Bot',
}

/** A flat emission history at `level` tonnes a year. */
function flatHistory(industry: Sector, level: number, config: GameConfig): PlayerProfile {
  const emissions: Record<number, number> = {}
  for (let y = 1; y <= config.emissions.historyYears; y++) emissions[y] = level
  return { industry, emissions }
}

/** Near-zero emission history for pure-trader bots (financial players). */
function flatTinyHistory(industry: Sector, config: GameConfig): PlayerProfile {
  return flatHistory(industry, config.emissions.traderHistoryLevel, config)
}

const roomCodeAlphabet = customAlphabet('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 4)

/**
 * Whether a round falls inside an announced window.
 *
 * Shared by every event that runs for a stretch of rounds. Worth one function because the
 * inclusive-both-ends convention is the kind of thing that gets written four times and
 * differs on the fourth.
 */
function inWindow(w: { fromYear: number; toYear: number } | null, year: number): boolean {
  return w !== null && year >= w.fromYear && year <= w.toYear
}

/** The referendum chat: longest message, shortest gap between two from one sender, lines kept. */
export const CHAT_MAX_CHARS = 280
export const CHAT_MIN_GAP_MS = 2000
export const CHAT_KEEP = 200

export class GameError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message)
    this.name = 'GameError'
  }
}

export class Session {
  readonly state: GameState
  readonly hostToken: string
  /**
   * Wall-clock of the last thing that happened in this room. Drives store eviction —
   * without it, finished classrooms were ticked 24×/min for the life of the process and
   * never freed.
   */
  lastActivity = Date.now()
  /** Set when the game ends, so the grace window is measured from the end, not from idle. */
  endedAt: number | null = null
  /** player token -> playerId */
  readonly playerTokens = new Map<string, string>()
  private readonly rng: Rng
  private orderSeq = 0
  /**
   * Until when (epoch ms) the auction's result covers the players' screens and the bots and agents
   * hold back. Set by the live server when the host opens the market; null in the simulator and in
   * training. Not part of `GameState`: it is about the screens, not about the game.
   */
  auctionResultUntil: number | null = null
  /** The price chart of the whole game. Screen only, so not part of `GameState` either. */
  readonly priceBars: PriceBar[] = []
  /** When this round's market opened (epoch ms). */
  private marketOpenedAt = 0

  /**
   * `override` is a deep-partial patch onto the shipped defaults — the entire interface a
   * simulation scenario needs to vary anything from the penalty rate to a sector's
   * abatement curve to the market maker's spread.
   */
  constructor(capMode: CapMode, seed?: number, override?: DeepPartial<GameConfig>) {
    const config = resolveConfig(override)
    const actualSeed = seed ?? Math.floor(Math.random() * 2 ** 31)
    this.rng = createRng(actualSeed)
    this.hostToken = nanoid()
    this.state = {
      roomCode: roomCodeAlphabet(),
      seed: actualSeed,
      capMode,
      phase: 'lobby',
      currentYear: config.emissions.firstGameYear,
      players: [],
      years: {},
      config,
      freeCreditLimit: null,
      subsidy: null,
      techUnlocks: [],
      energyCrisis: null,
      rateCut: null,
      nuclearClosure: null,
      freeAllocationCut: null,
      referendum: null,
      borrowLimitRule: null,
      screening: {},
      stockBooks: {},
      stockBooksYear: null,
    }
  }

  private get mechanism() {
    if (!this.state.capMode) throw new GameError('NO_MODE', 'No cap mode selected.')
    return CAP_MECHANISMS[this.state.capMode]
  }

  /**
   * The config a year is allocated under: the session's own, with the hybrid free shares cut
   * once a free allocation cut is in force. The cap is untouched, so the hybrid pool
   * (`cap − free`) grows by exactly what the cut takes away.
   */
  allocationConfig(year: number): GameConfig {
    const config = this.state.config
    const cut = this.state.freeAllocationCut
    if (this.state.capMode !== 'hybrid' || !cut || year < cut.fromYear) return config
    const shares = config.allocation.hybridFreeShare
    return {
      ...config,
      allocation: {
        ...config.allocation,
        hybridFreeShare: Object.fromEntries(
          Object.entries(shares).map(([industry, share]) => [industry, share * cut.factor]),
        ) as typeof shares,
      },
    }
  }

  currentYearRecord(): YearRecord | null {
    return this.state.years[this.state.currentYear] ?? null
  }

  /** Capacity guard shared by humans and bots. `maxPlayers: 0` means no limit. */
  private requireRoom() {
    const { maxPlayers } = this.state.config.session
    if (maxPlayers > 0 && this.state.players.length >= maxPlayers) {
      throw new GameError('FULL', 'This session is full.')
    }
  }

  private requirePhase(...phases: GameState['phase'][]) {
    if (!phases.includes(this.state.phase)) {
      throw new GameError(
        'WRONG_PHASE',
        `Action not allowed in phase "${this.state.phase}".`,
      )
    }
  }

  private totalBaseline(): number {
    return this.state.players.reduce(
      (s, p) => s + (p.emissions[this.state.config.emissions.baselineYear] ?? 0),
      0,
    )
  }

  // ---- borrowing ----

  /** Whether this session lets companies borrow from next year's share at all. */
  get borrowingEnabled(): boolean {
    return this.state.config.market.borrowing.enabled && this.state.capMode !== null
  }

  /**
   * What a company's borrowing is measured against — `'auction'` (its slice of next year's
   * auction supply) under a regime that runs an auction, `'free'` (its next free allocation)
   * otherwise.
   */
  get borrowBasis(): 'auction' | 'free' {
    return this.usesAuction ? 'auction' : 'free'
  }

  /**
   * Each company's share of NEXT year: its baseline slice of next year's auction supply, or
   * its next free allocation. Pure-trader bots emit nothing and have no share.
   */
  nextYearShares(): Record<string, number> {
    const { players } = this.state
    const next = this.state.currentYear + 1
    const config = this.allocationConfig(next)
    return this.splitShares(
      this.borrowBasis === 'auction' ? this.mechanism.poolFor(players, next, config, this.totalBaseline()) : 0,
      this.borrowBasis === 'auction' ? {} : this.mechanism.allocate(players, next, this.state.freeCreditLimit ?? 0, config),
    )
  }

  /** Each company's share of a year from that year's auction pool (by baseline) or its free allocation. */
  private splitShares(pool: number, allocation: Record<string, number>): Record<string, number> {
    const { config, players } = this.state
    if (this.borrowBasis === 'auction') {
      const baseline = (p: Player) => (isPureTrader(p) ? 0 : (p.emissions[config.emissions.baselineYear] ?? 0))
      const total = players.reduce((a, p) => a + baseline(p), 0)
      return Object.fromEntries(players.map((p) => [p.id, total > 0 ? round1((pool * baseline(p)) / total) : 0]))
    }
    return Object.fromEntries(players.map((p) => [p.id, isPureTrader(p) ? 0 : round1(allocation[p.id] ?? 0)]))
  }

  /**
   * Decides last year's waiting shortfalls, now that the year they borrow from has opened and its
   * share is known (the user's rule, 2026-11-06): the room is the limit × this year's real share
   * (and no more than a voted cap × last year's planned emission); that much is borrowed, unfined;
   * the rest is fined now, on this year's bill (`carriedPenalty`), and stays owed like any debt.
   * With no next year — the game is over — nothing can be borrowed and it is all fined at once.
   */
  private resolveBorrowing(prev: YearRecord | undefined, next: { record: YearRecord; pool: number; allocation: Record<string, number> } | null) {
    if (!prev?.borrowPending) return
    const { limitFrac } = this.state.config.market.borrowing
    const rule = this.state.borrowLimitRule
    const shares = next ? this.splitShares(next.pool, next.allocation) : {}
    prev.borrowed ??= {}
    prev.borrowFined ??= {}
    if (next) {
      next.record.carriedPenalty = {}
      next.record.carriedDecision = {}
    }
    for (const [id, w] of Object.entries(prev.borrowPending)) {
      let room = next ? (limitFrac === null ? Infinity : round1(limitFrac * (shares[id] ?? 0))) : 0
      if (rule && prev.year >= rule.fromYear) room = Math.min(room, round1(rule.frac * w.planned))
      const borrowed = round1(Math.min(w.short, room))
      const fined = round1(w.short - borrowed)
      prev.borrowed[id] = borrowed
      prev.borrowFined[id] = fined
      const fine = round1(fined * w.penaltyRate)
      // The ledger valued the whole planned shortfall at last year's price; what turns out
      // unborrowed is scored at the fine instead, as it always was.
      const decision = round1(Math.max(0, w.plannedShort - room) * (w.penaltyRate - w.refPrice))
      if (next) {
        next.record.carriedPenalty![id] = fine
        next.record.carriedDecision![id] = decision
      } else {
        const player = this.getPlayer(id)
        if (player) {
          player.score = round1(player.score + fine)
          player.decisionScore = round1(player.decisionScore + decision)
        }
      }
    }
    delete prev.borrowPending
  }

  /**
   * The most each company may borrow this year: the limit × its share (Infinity with no limit),
   * and no more than the voted cap × its planned emission once a borrowing referendum passed.
   * Whatever a shortfall exceeds the room by is fined at settlement, as it always was.
   */
  borrowRooms(): Record<string, number> {
    const { limitFrac } = this.state.config.market.borrowing
    const shares = this.nextYearShares()
    const year = this.state.currentYear
    const rule = this.state.borrowLimitRule
    const capped = rule !== null && year >= rule.fromYear
    return Object.fromEntries(
      this.state.players.map((p) => {
        if (!this.borrowingEnabled || isPureTrader(p)) return [p.id, 0]
        const room = limitFrac === null ? Infinity : round1(limitFrac * (shares[p.id] ?? 0))
        return [p.id, capped ? Math.min(room, round1(rule!.frac * this.plannedFor(p, year))) : room]
      }),
    )
  }

  /** Whether the company has borrowing selected this year — it starts out selected. */
  borrowOptedIn(playerId: string): boolean {
    return !this.currentYearRecord()?.borrowOptOut?.[playerId]
  }

  // ---- market-cornering screening ----

  /**
   * At a round's close: the one-round cornering screen (`screenRound`) and the stock ledger's
   * colours, onto the instructor's list. A company once listed stays listed, with its log; only
   * the one-round screen's flags drive what the company is told and how bots react (`holdRounds`).
   */
  private screenSettledRound(record: YearRecord) {
    const cfg = this.state.config.screening
    if (!cfg.enabled) return
    const flags = screenRound(
      {
        companies: this.state.players.map((p) => ({
          id: p.id,
          exempt: p.botType === 'marketMaker',
          planned: this.plannedFor(p, record.year),
          freeAllocation: record.freeAllocation[p.id] ?? 0,
          carriedIn: record.carriedIn[p.id] ?? 0,
          auctionAward: this.usesAuction ? (record.regulatorGranted[p.id] ?? 0) : 0,
        })),
        pool: this.usesAuction ? record.regulatorPool : 0,
        auctionPrice: record.auctionPrice,
        previousClose: this.previousMarketPrice(),
        trades: record.trades,
      },
      cfg,
    )
    const books = this.stockBooksNow()
    for (const p of this.state.players) {
      const classic = flags[p.id]
      const signals = this.screeningSignals(p.id, books)
      if (!classic && signals.color === 'none') continue
      const entry = this.listCompany(p.id, record.year)
      if (classic) {
        entry.lastFlaggedYear = record.year
        entry.flaggedRounds += 1
        entry.reasons = classic
        entry.status = 'watch'
      } else if (entry.status !== 'watch' && this.screeningOpenProfit(p.id, books) > 0.5) {
        // Cleared or penalised, and it has made new extra profit since: open again.
        entry.status = 'watch'
      }
      entry.log.push({ year: record.year, color: signals.color, reasons: [...(classic ?? []), ...signals.reasons] })
    }
  }

  /** The company's list entry, created (listed for good) if it has none. */
  private listCompany(playerId: string, year: number): ScreeningEntry {
    let entry = this.state.screening[playerId]
    if (!entry) {
      entry = { lastFlaggedYear: null, flaggedRounds: 0, reasons: [], status: 'watch', penalties: [], listedYear: year, log: [], collected: 0, cleared: 0 }
      this.state.screening[playerId] = entry
    }
    return entry
  }

  /** Whether the company is under screening: flagged within `screening.holdRounds`, not cleared. */
  isUnderScreening(playerId: string): boolean {
    const entry = this.state.screening[playerId]
    if (!entry || entry.status === 'cleared' || entry.lastFlaggedYear === null) return false
    return this.state.currentYear - entry.lastFlaggedYear < this.state.config.screening.holdRounds
  }

  /** The stock ledger's inputs for one year: each company's keep line, opening holdings and auction award. */
  private stockCompanies(record: YearRecord) {
    const { keepMultiple } = this.state.config.screening
    return this.state.players.map((p) => ({
      id: p.id,
      exempt: isPureTrader(p),
      keep: keepMultiple * this.plannedFor(p, record.year),
      startHeld: (record.freeAllocation[p.id] ?? 0) + (record.carriedIn[p.id] ?? 0),
      award: record.regulatorGranted[p.id] ?? 0,
      awardPrice: record.primaryPrice ?? 0,
    }))
  }

  /** The stock ledger as it stands now: the closed years, plus the year in progress replayed on top. */
  stockBooksNow(): Record<string, StockBook> {
    const record = this.currentYearRecord()
    if (!record || this.state.stockBooksYear === record.year) return this.state.stockBooks
    return replayStockYear(this.state.stockBooks, this.stockCompanies(record), record.trades, record.confiscations ?? [])
  }

  /** Extra profit realised and not yet charged back or waived (€). */
  screeningOpenProfit(playerId: string, books = this.stockBooksNow()): number {
    const entry = this.state.screening[playerId]
    const realized = books[playerId]?.realized ?? 0
    return Math.max(0, realized - (entry?.collected ?? 0) - (entry?.cleared ?? 0))
  }

  /** The company's colour on the host's list now, and why. */
  screeningSignals(playerId: string, books = this.stockBooksNow()) {
    const player = this.getPlayer(playerId)
    const cfg = this.state.config.screening
    if (!player || isPureTrader(player)) return { color: 'none' as const, excessRatio: 0, profitPerTonne: 0, reasons: [] as string[] }
    const baseline = player.emissions[this.state.config.emissions.baselineYear] ?? 0
    return stockSignals(books[playerId] ?? EMPTY_BOOK, this.plannedEmission(playerId), baseline, this.screeningOpenProfit(playerId, books), cfg)
  }

  /** What a penalty would take back now: holdings above `keepMultiple` × its planned emission. */
  screeningTakeable(playerId: string): number {
    const keep = this.state.config.screening.keepMultiple * this.plannedEmission(playerId)
    return round1(Math.max(0, this.creditsHeld(playerId) - keep))
  }

  /**
   * The fair price taken-back credits are offered at: the LOWEST of this round's auction price,
   * the market's recent prints and last round's close, and never above the fine. Any one of
   * them may be what the cornering pushed up — a company bidding alone sets the auction price
   * itself — so the regulator never sells at a price the manipulation could have made.
   */
  screeningReleasePrice(): number {
    const record = this.currentYearRecord()!
    const candidates = [
      record.auctionPrice && record.auctionPrice > 0 ? record.auctionPrice : null,
      meanOfLast(record.trades, this.state.config.market.referenceTrades),
      this.previousMarketPrice(),
    ].filter((x): x is number => x !== null && x > 0)
    const fair = candidates.length ? Math.min(...candidates) : this.openingReference()
    return round1(Math.min(fair, this.state.config.market.penaltyRate))
  }

  /**
   * The instructor penalises a company on the list (or one the colours show yellow or red right
   * now). In any phase, and after the fact (the user's rule, 2026-11-18, after MAR):
   *  - the extra profit it made selling stock bought above `keepMultiple` × its need, not yet
   *    charged or waived, is returned and `fineMultiple` × it is charged on top — to `score` AND
   *    `decisionScore`, so the leaderboard sees it;
   *  - while the market is open, what it holds above `keepMultiple` × its planned emission is
   *    also taken back and offered to the market at a fair price (outside the trade window
   *    there is no one to sell it to, so that part waits for the next press).
   */
  screeningPenalize(playerId: string): { qty: number; price: number; profit: number; charged: number } {
    const cfg = this.state.config.screening
    const player = this.getPlayer(playerId)
    if (!player) throw new GameError('NO_PLAYER', 'Player not found.')
    if (!cfg.enabled) throw new GameError('SCREENING_OFF', 'Market screening is switched off in this session.')
    const books = this.stockBooksNow()
    if (!this.state.screening[playerId] && this.screeningSignals(playerId, books).color === 'none') {
      throw new GameError('NOT_SCREENED', 'This company is not on the screening list.')
    }
    const profit = this.screeningOpenProfit(playerId, books)
    const takeable = this.state.phase === 'trade' ? this.screeningTakeable(playerId) : 0
    if (profit <= 0.5 && takeable <= 0) {
      throw new GameError(
        'NOTHING_TO_TAKE',
        `Nothing to collect: no extra profit from stock bought above ${cfg.keepMultiple}× its planned emission, and ` +
          (this.state.phase === 'trade' ? 'nothing held above it to take back.' : 'credits can only be taken back while the market is open.'),
      )
    }
    const record = this.currentYearRecord()!
    const entry = this.listCompany(playerId, record.year)
    let qty = 0
    let price = 0
    if (takeable > 0) {
      qty = takeable
      // Its own asks first, so taking credits back never leaves it offering tonnes it no longer has.
      for (const order of record.orders.filter((o) => o.playerId === playerId && o.side === 'sell' && o.status === 'open')) {
        this.cancelOrder(playerId, order.id)
      }
      record.confiscated = { ...record.confiscated, [playerId]: round1((record.confiscated?.[playerId] ?? 0) + qty) }
      record.confiscations = [...(record.confiscations ?? []), { playerId, qty, atTrade: record.trades.length }]
      price = this.screeningReleasePrice()
      this.submitOrder(SCREENING_ID, 'sell', qty, price)
    }
    const charged = profit > 0.5 ? round1(profit * (1 + cfg.fineMultiple)) : 0
    if (charged > 0) {
      player.score = round1(player.score + charged)
      player.decisionScore = round1(player.decisionScore + charged)
      entry.collected += profit
    }
    entry.status = 'penalized'
    entry.penalties.push({ year: record.year, qty, price, profit: round1(profit), charged })
    entry.log.push({
      year: record.year,
      color: this.screeningSignals(playerId).color,
      reasons: [
        `penalised by the instructor: ${charged > 0 ? `€${Math.round(charged).toLocaleString('en-US')} charged (€${Math.round(profit).toLocaleString('en-US')} extra profit returned + ${cfg.fineMultiple}× it)` : 'no extra profit to charge'}` +
          (qty > 0 ? `, ${qty.toLocaleString('en-US')} t taken back` : ''),
      ],
    })
    return { qty, price, profit: round1(profit), charged }
  }

  /**
   * The instructor judges the company fine: its open extra profit is waived and its status set to
   * cleared. It stays listed with its log; a new flag or new extra profit reopens it.
   */
  screeningClear(playerId: string) {
    const entry = this.state.screening[playerId]
    if (!entry) throw new GameError('NOT_SCREENED', 'This company is not on the screening list.')
    const waived = this.screeningOpenProfit(playerId)
    entry.cleared += waived
    entry.status = 'cleared'
    entry.log.push({
      year: this.state.currentYear,
      color: this.screeningSignals(playerId).color,
      reasons: [`cleared by the instructor${waived > 0.5 ? `, €${Math.round(waived).toLocaleString('en-US')} of extra profit waived` : ''}`],
    })
  }

  /**
   * Select or clear "cover a shortfall from next year's share" for this year. Open until the
   * year settles; the option is selected again when the next year opens.
   */
  setBorrowOptIn(playerId: string, on: boolean) {
    this.requirePhase('cap', 'reveal', 'trade')
    if (!this.borrowingEnabled) {
      throw new GameError('WRONG_MODE', 'Borrowing is switched off in this session.')
    }
    const record = this.currentYearRecord()!
    if (on) {
      if (record.borrowOptOut) delete record.borrowOptOut[playerId]
    } else {
      record.borrowOptOut = { ...record.borrowOptOut, [playerId]: true }
    }
  }

  /**
   * Credits a player holds: free + cap-stage (auction) + carry banked from prior
   * years (or minus a make-good debt) + net traded in the market.
   */
  creditsHeld(playerId: string): number {
    const record = this.currentYearRecord()
    if (!record) return 0
    return round1(
      (record.freeAllocation[playerId] ?? 0) +
        (record.regulatorGranted[playerId] ?? 0) +
        (record.carriedIn[playerId] ?? 0) +
        tradedNet(record.trades, playerId) -
        (record.confiscated?.[playerId] ?? 0),
    )
  }

  /**
   * Most recent SETTLED year's discovered market price (VWAP → last → auction),
   * or null before any year has traded. Used as the reference the bots anchor to
   * and shown to players as the previous round's price signal.
   */
  previousMarketPrice(): number | null {
    const n = this.state.config.market.referenceTrades
    const completed = Object.values(this.state.years)
      .filter((y) => y.year !== this.state.currentYear && Object.keys(y.realized).length > 0)
      .sort((a, b) => b.year - a.year)
    for (const y of completed) {
      // The CLOSING price, not the yearly average: the volume-weighted mean of the last few
      // prints. A year that swung widely used to hand the next one a number that matched
      // neither where it traded most recently nor where anyone expected it to open.
      const closing = vwapOfLast(y.trades, n)
      if (closing !== null) return closing
      const mv = buildMarketView(y.orders, y.trades)
      if (mv.lastPrice !== null) return mv.lastPrice
      if (y.auctionPrice) return y.auctionPrice
    }
    return null
  }

  /**
   * The discovered price of each of the last `n` completed rounds, most recent first: the
   * closing price (volume-weighted last `market.referenceTrades` prints), else the last trade,
   * else the auction price. Null for a round that traded nothing or does not exist yet.
   */
  recentRoundPrices(n: number): (number | null)[] {
    const k = this.state.config.market.referenceTrades
    const completed = Object.values(this.state.years)
      .filter((y) => y.year !== this.state.currentYear && Object.keys(y.realized).length > 0)
      .sort((a, b) => b.year - a.year)
    return Array.from({ length: n }, (_, i) => {
      const y = completed[i]
      if (!y) return null
      return vwapOfLast(y.trades, k) ?? buildMarketView(y.orders, y.trades).lastPrice ?? (y.auctionPrice || null)
    })
  }

  /**
   * The year's opening reference price: the last discovered market price, falling
   * back to half the penalty as a neutral first-year default. This is the price
   * signal the bots anchor to and the price the trader-bot seed is sold at.
   */
  openingReference(): number {
    const { penaltyRate, openingReferenceFraction } = this.state.config.market
    return this.previousMarketPrice() ?? penaltyRate * openingReferenceFraction
  }

  /**
   * Total allowances in circulation this year: the primary supply plus everything
   * handed out for free. Under auctioning free allocation is 0, so this is just the
   * auction pool; under the free-allocation modes it is the class's allocation.
   */
  circulatingCap(): number {
    const record = this.currentYearRecord()
    if (!record) return 0
    const free = Object.values(record.freeAllocation).reduce((a, b) => a + b, 0)
    // Reserve credits only count once SOLD — an unfilled rung is an offer, not supply.
    return round1(record.regulatorPool + free + record.reserveReleased)
  }

  /** Whether this session's mechanism runs a sealed-bid auction at the cap stage. */
  get usesAuction(): boolean {
    return this.state.capMode !== null && this.mechanism.usesAuction
  }

  /**
   * Announce a green subsidy: a window in which installing abatement capacity is cheaper.
   *
   * Deliberately does NOT start now. `leadRounds` sits between the announcement and the
   * first discounted round, and that gap is the event: a company about to retrofit has to
   * decide whether to buy at today's price or wait and pay less for capacity that then
   * arrives a year later than it wanted it. Starting immediately would just be a cheaper
   * world, which is a setting, not a decision.
   *
   * Allowed in any phase — an instructor should be able to react to what the market is
   * doing without waiting for the year to turn. Replacing a standing announcement is
   * allowed too, and is how a subsidy gets cancelled or extended.
   */
  announceSubsidy(rounds: number) {
    if (!Number.isFinite(rounds) || rounds < 1 || rounds > 20) {
      throw new GameError('BAD_SUBSIDY', 'Subsidy length must be between 1 and 20 rounds.')
    }
    const { discount, leadRounds } = this.state.config.abatement.subsidy
    const fromYear = this.state.currentYear + leadRounds
    this.state.subsidy = {
      announcedIn: this.state.currentYear,
      fromYear,
      toYear: fromYear + Math.floor(rounds) - 1,
      discount,
    }
    return this.state.subsidy
  }

  /** Withdraw a standing announcement. A window already running can be cut short this way. */
  cancelSubsidy() {
    this.state.subsidy = null
  }

  /**
   * Announce a technology breakthrough: a higher lifetime abatement budget.
   *
   * `scope` is the extension point. Today the host announces one for the whole class
   * (`null`), which is the only trigger wired up; the model is per-company so that letting a
   * company research or buy its own unlock later is a new TRIGGER rather than a new
   * mechanic — nothing downstream reads a global ceiling any more.
   */
  announceTech(args: { cap?: number; label?: string; scope?: string[] | null } = {}) {
    const cfg = this.state.config.abatement.tech
    const cap = args.cap ?? cfg.lifetimeCap
    if (!Number.isFinite(cap) || cap <= 0 || cap > 1) {
      throw new GameError('BAD_TECH', 'Technology cap must be between 0 and 1.')
    }
    const unlock: TechUnlock = {
      id: nanoid(8),
      label: args.label?.trim() || 'Technology breakthrough',
      announcedIn: this.state.currentYear,
      fromYear: this.state.currentYear + cfg.leadRounds,
      lifetimeCap: Math.round(cap * 100) / 100,
      scope: args.scope ?? null,
    }
    this.state.techUnlocks.push(unlock)
    return unlock
  }

  /** Withdraw a breakthrough by id, or the most recent one. */
  cancelTech(id?: string) {
    if (id) this.state.techUnlocks = this.state.techUnlocks.filter((u) => u.id !== id)
    else this.state.techUnlocks.pop()
  }

  /** Unlocks in force for one company in a given round. */
  techUnlocksFor(playerId: string, year: number): TechUnlock[] {
    return this.state.techUnlocks.filter(
      (u) => year >= u.fromYear && (u.scope === null || u.scope.includes(playerId)),
    )
  }

  /**
   * How much of its own un-abated emissions this company may EVER cut.
   *
   * The config value is the floor; a breakthrough raises it. Composed by MAXIMUM, so two
   * unlocks do not stack into a budget above 100%. Everything that clamps, prices or scores
   * an install reads this — a ceiling only some of them knew about would let a player buy
   * capacity the scorer thinks was impossible.
   */
  lifetimeCapFor(playerId: string, year = this.state.currentYear): number {
    const base = this.state.config.abatement.lifetimeCap
    const best = this.techUnlocksFor(playerId, year).reduce(
      (m, u) => Math.max(m, u.lifetimeCap),
      base,
    )
    return Math.max(0, Math.min(1, best))
  }

  /**
   * How far this company may commit THIS round — the lifetime budget and the per-round step
   * limit, whichever binds first.
   *
   * The step limit is multiplicative on what is still uncut, so consecutive rounds compose as
   * a product: `1 − (1 − opening)·(1 − perRoundCap)`. That is the whole reason the two
   * ceilings are separate numbers — one shapes how fast the class may decarbonise, the other
   * how far it may ever get, and before this existed the second was doing both jobs badly
   * (the class hit the lifetime cap in round 3 and the remaining seven rounds had no
   * abatement decision left in them).
   *
   * ANCHORED TO THE ROUND'S OPENING LEVEL. `record.abatement` is written once in `openYear`
   * and never moves during the round, which is exactly what makes the cap bind: measuring
   * against the live `abatementCommitted` would let a company step to 20%, be re-measured
   * there, step to 36%, and walk the whole budget inside one round.
   *
   * Never returns less than what the company has already committed — a mid-game tightening
   * binds future installs only, and `setAbatement` rejects going down.
   */
  roundAbatementCeiling(playerId: string, year = this.state.currentYear): number {
    const lifetime = this.lifetimeCapFor(playerId, year)
    const step = this.state.config.abatement.perRoundCap
    if (!(step > 0) || step >= 1) return lifetime
    const record = this.state.years[year]
    const player = this.getPlayer(playerId)
    const opening = record?.abatement[playerId] ?? player?.abatementInForce ?? 0
    const stepCeiling = 1 - (1 - opening) * (1 - step)
    const committed = player?.abatementCommitted ?? 0
    return Math.max(committed, Math.min(lifetime, stepCeiling))
  }

  /**
   * The multiplier on install cost for a given year: below 1 while a subsidy is running.
   *
   * Everything that prices a retrofit reads this — `setAbatement` for humans, the agents'
   * `planInstall`, and the scoring benchmark. They must agree: a discount the benchmark
   * cannot see would score a company for correctly taking it.
   */
  subsidyFactor(year: number): number {
    const s = this.state.subsidy
    if (!s || year < s.fromYear || year > s.toYear) return 1
    return Math.max(0, 1 - s.discount)
  }

  /** Whether the discount is live in the round being played right now. */
  get subsidyActive(): boolean {
    return this.subsidyFactor(this.state.currentYear) < 1
  }

  // ---- energy crisis ----

  /**
   * Whether a year's emissions have already been drawn. The boundary between a round that
   * an event can still reach and one that is history.
   */
  private yearRealized(year: number): boolean {
    const record = this.state.years[year]
    return !!record && Object.keys(record.realized).length > 0
  }

  /**
   * The round a shock declared right now would land in: this one while its emissions are
   * still undrawn, the next one once they are.
   *
   * Sent to the host panel as a NUMBER rather than as the rule that produces it, for the same
   * reason `YouView.abatementFixedCost` is — the instructor is about to say the round out
   * loud, and a client re-deriving it from the phase could disagree with the server that
   * actually decides it.
   */
  nextShockRound(): number {
    const current = this.state.currentYear
    return this.yearRealized(current) ? current + 1 : current
  }

  /**
   * Declare an energy crisis: gas is short, coal comes back on the grid, and every company
   * emits `emissions.energyCrisis.magnitude` more for `rounds` rounds.
   *
   * Unlike the subsidy this starts NOW, and "now" has an exact meaning here. Emissions are
   * drawn exactly once per round, at `closeTrade`, so a crisis declared while the round is
   * still open lands in THIS round — including mid-trade, which is the version worth having:
   * the class watches its own gap open and has to re-cover it at whatever the book is asking.
   * Declared after the round has settled, it opens next round instead; a shock cannot
   * retroactively change an emission the class has already been fined for.
   *
   * Re-declaring while one is running EXTENDS it rather than restarting it — the step up has
   * already been taken and firing it again would compound a shock documented as a step. So
   * `rounds` always means "this many more rounds from here", whether it is the first
   * declaration or the third.
   */
  announceEnergyCrisis(rounds: number): EnergyCrisis {
    if (!Number.isFinite(rounds) || rounds < 1 || rounds > 20) {
      throw new GameError('BAD_CRISIS', 'Crisis length must be between 1 and 20 rounds.')
    }
    const { magnitude } = this.state.config.emissions.energyCrisis
    const current = this.state.currentYear
    const first = this.nextShockRound()
    const existing = this.state.energyCrisis
    const running = inWindow(existing, first)
    this.state.energyCrisis = {
      announcedIn: current,
      fromYear: running ? existing!.fromYear : first,
      toYear: first + Math.floor(rounds) - 1,
      magnitude,
    }
    this.restampOpenYear()
    return this.state.energyCrisis
  }

  /**
   * Lift a crisis early.
   *
   * Deliberately NOT a null assignment. The step up is already in the emission history —
   * `expectedEmission` reads last year's realized — so deleting the window would delete the
   * step back DOWN along with it and strand the class ten percent above trend for the rest of
   * the game, with no announcement ever having said so. Truncating to the last round it
   * actually reached leaves `emissionFactorFor` to fire the recovery exactly once, on
   * schedule. A crisis that never took effect is dropped outright, because there is no step
   * to undo.
   */
  cancelEnergyCrisis() {
    const crisis = this.state.energyCrisis
    if (!crisis) return
    const lastAffected = this.yearRealized(this.state.currentYear)
      ? this.state.currentYear
      : this.state.currentYear - 1
    this.state.energyCrisis =
      lastAffected < crisis.fromYear ? null : { ...crisis, toYear: lastAffected }
    this.restampOpenYear()
  }

  /**
   * Announce that nuclear plants are closing: from `leadRounds` after this round (or the round
   * a shock would land in now, with no lead), every company emits `nuclear.magnitude` more, a
   * sector listed in `nuclear.sectorMagnitude` its own figure — for good. Once per game: the
   * plants close once.
   */
  announceNuclear(): NuclearClosure {
    if (this.state.nuclearClosure) {
      throw new GameError('ALREADY_ANNOUNCED', 'The nuclear closure has already been announced.')
    }
    const { magnitude, sectorMagnitude, leadRounds } = this.state.config.emissions.nuclear
    const current = this.state.currentYear
    this.state.nuclearClosure = {
      announcedIn: current,
      fromYear: leadRounds === 0 ? this.nextShockRound() : current + leadRounds,
      magnitude,
      sectorMagnitude: { ...sectorMagnitude },
    }
    this.restampOpenYear()
    return this.state.nuclearClosure
  }

  /**
   * Withdraw the closure before it lands. Once its round's emissions are drawn the step is in
   * the emission history for good, and there is nothing to withdraw.
   */
  cancelNuclear() {
    const closure = this.state.nuclearClosure
    if (!closure) return
    if (this.yearRealized(closure.fromYear) || this.state.currentYear > closure.fromYear) {
      throw new GameError('PERMANENT', 'The plants have closed: the closure can no longer be withdrawn.')
    }
    this.state.nuclearClosure = null
    this.restampOpenYear()
  }

  /**
   * Announce the hybrid free allocation cut: every sector's free share × `freeCut.factor`, for
   * good, from `leadRounds` after this round — never before the next allocation, since this
   * round's has already been issued. Hybrid only: elsewhere there is no auction for the cut to
   * go to, and the event is off.
   */
  announceFreeCut(): FreeAllocationCut {
    if (this.state.capMode !== 'hybrid') {
      throw new GameError('WRONG_MODE', 'The free allocation cut applies to the hybrid mode only.')
    }
    if (this.state.freeAllocationCut) {
      throw new GameError('ALREADY_ANNOUNCED', 'The free allocation cut has already been announced.')
    }
    const { factor, leadRounds } = this.state.config.allocation.freeCut
    const current = this.state.currentYear
    const nextAllocation = this.state.years[current] ? current + 1 : current
    this.state.freeAllocationCut = {
      announcedIn: current,
      fromYear: Math.max(nextAllocation, current + leadRounds),
      factor,
    }
    return this.state.freeAllocationCut
  }

  /** Withdraw the cut before the first allocation it reaches is issued. */
  cancelFreeCut() {
    const cut = this.state.freeAllocationCut
    if (!cut) return
    if (this.state.years[cut.fromYear]) {
      throw new GameError('PERMANENT', 'The cut is in force: it can no longer be withdrawn.')
    }
    this.state.freeAllocationCut = null
  }

  /**
   * The nuclear closure's level for a sector in a round: 1 + its step from `fromYear` on, else 1.
   * Always 1 for the market-maker sector: it has no production for the closure to push up.
   */
  private nuclearLevel(year: number, sector: Sector): number {
    const closure = this.state.nuclearClosure
    if (!closure || year < closure.fromYear || !isIndustry(sector)) return 1
    return 1 + (closure.sectorMagnitude[sector] ?? closure.magnitude)
  }

  /**
   * The closure's increment for a sector in a round — `1 + m` in the round it lands, 1 in every
   * other — by the same telescoping as `emissionFactorFor`: expectations walk off last year's
   * realized emission, so the step is taken once and then carried, never compounded.
   */
  sectorFactorFor(year: number, sector: Sector): number {
    return this.nuclearLevel(year, sector) / this.nuclearLevel(year - 1, sector)
  }

  /** The closure's increments for every sector in a round, or undefined in a game without one. */
  private sectorFactors(year: number): Partial<Record<Industry, number>> | undefined {
    if (!this.state.nuclearClosure) return undefined
    return Object.fromEntries(INDUSTRY_NAMES.map((i) => [i, this.sectorFactorFor(year, i)])) as Partial<Record<Industry, number>>
  }

  /**
   * The level the class's emissions sit at in a round, against their own trend: the product
   * of every demand shock running in it. 1 when nothing is.
   *
   * **Multiplied, not maxed.** An energy crisis and a rate cut are different causes — fuel
   * substitution and cheap credit — so a class living through both emits more than either
   * would produce alone. Taking the larger of the two would silently make the second event
   * free for as long as the first outweighed it.
   *
   * The telescoping in `emissionFactorFor` keeps working term by term, which is what lets the
   * two overlap safely: when one window closes while the other is still open, the ratio is
   * exactly that one shock unwinding and the other holds its level untouched.
   */
  private emissionLevel(year: number): number {
    let level = 1
    const crisis = this.state.energyCrisis
    if (inWindow(crisis, year)) level *= 1 + crisis!.magnitude
    const cut = this.state.rateCut
    if (inWindow(cut, year)) level *= 1 + cut!.demandIncrease
    return level
  }

  /**
   * The multiplier on this year's expected emission, relative to last year's realized one.
   *
   * The INCREMENT between two levels, never the standing level — the same telescoping trick
   * `incrementalFraction` plays for abatement capacity, and it is here for the identical
   * reason. Expectations are a random walk off last year's realized emission, so multiplying
   * by `1 + magnitude` every round of a crisis would compound it: three rounds at 10% would
   * end 33% above trend instead of 10%, and nothing would ever bring it back.
   *
   * As a ratio it produces exactly the three behaviours that ARE the event:
   *
   *     opening round    (1 + m) / 1        the step up
   *     rounds after     (1 + m) / (1 + m)  holds the raised level
   *     recovery round   1 / (1 + m)        the step back down, onto the original trend
   *
   * The recovery DIVIDES rather than subtracting, and the difference is not cosmetic: `×0.9`
   * undoing a `×1.1` leaves the class permanently 1% below where it would have been, a dent
   * no announcement mentioned and one that every later round would inherit.
   */
  emissionFactorFor(year: number): number {
    return this.emissionLevel(year) / this.emissionLevel(year - 1)
  }

  /**
   * Re-stamp the open round's factor after the window moved under it.
   *
   * Only the current round, and only while its emissions are undrawn. A settled year keeps
   * the stamp its numbers were drawn around — see `YearRecord.emissionFactor`.
   */
  private restampOpenYear() {
    const record = this.currentYearRecord()
    if (!record || this.yearRealized(record.year)) return
    record.emissionFactor = this.emissionFactorFor(record.year)
    const sectors = this.sectorFactors(record.year)
    if (sectors) record.sectorEmissionFactor = sectors
    else delete record.sectorEmissionFactor
  }

  /**
   * Whether the ENERGY CRISIS specifically is raising emissions right now.
   *
   * Asks about its own window rather than about the emission level, which a rate cut also
   * moves — a getter named for one event must not answer true because a different one is
   * running.
   */
  get energyCrisisActive(): boolean {
    return inWindow(this.state.energyCrisis, this.state.currentYear)
  }

  // ---- interest-rate cut ----

  /**
   * Trigger a cut in global interest rates: cheap credit for `emissions.rateCut.rounds`
   * rounds, pulling the game two ways at once — retrofits get cheaper, and the demand the
   * cheap credit creates pushes emissions up.
   *
   * Lands by the same rule as the energy crisis (`nextShockRound`) and re-triggering extends
   * rather than restarting, for the same reason: the demand step is a step, and firing it
   * twice would compound a shock documented as one.
   *
   * Length is NOT a parameter. The other immediate event lets the instructor set it because
   * the story there is "how long until this is fixed"; here the story is a rate cycle, which
   * nobody announces the end of, and a single button keeps the event from reading as a dial
   * the class could be told the setting of.
   */
  announceRateCut(): RateCut {
    const cfg = this.state.config.emissions.rateCut
    const current = this.state.currentYear
    const first = this.nextShockRound()
    const existing = this.state.rateCut
    const running = inWindow(existing, first)
    this.state.rateCut = {
      announcedIn: current,
      fromYear: running ? existing!.fromYear : first,
      toYear: first + Math.floor(cfg.rounds) - 1,
      investmentDiscount: cfg.investmentDiscount,
      demandIncrease: cfg.demandIncrease,
    }
    this.restampOpenYear()
    return this.state.rateCut
  }

  /**
   * End a rate cut early.
   *
   * Truncates rather than deleting, exactly as `cancelEnergyCrisis` does and for the same
   * reason — the demand arm has already stepped the class up through its realized emissions,
   * so dropping the window would drop the step back down with it. The investment arm needs no
   * such care: it is priced per install, at the moment of the install, and nothing carries.
   */
  cancelRateCut() {
    const cut = this.state.rateCut
    if (!cut) return
    const lastAffected = this.yearRealized(this.state.currentYear)
      ? this.state.currentYear
      : this.state.currentYear - 1
    this.state.rateCut = lastAffected < cut.fromYear ? null : { ...cut, toYear: lastAffected }
    this.restampOpenYear()
  }

  /**
   * The multiplier on what a retrofit costs in a given round — every discount in force,
   * composed.
   *
   * **This, not `subsidyFactor`, is what everything pricing an install must read**:
   * `setAbatement` for humans, the agents' `planInstall`, the scoring benchmark, and the
   * number sent to the client for its preview. They have to agree — a discount the benchmark
   * could not see would score a company for correctly taking it, which is the defect the
   * subsidy's `costFactor` was added to fix, and a second discount reintroduces it once for
   * every call site that still asks the old question.
   *
   * Multiplied for the same reason `emissionLevel` is: two discounts from different causes
   * both apply, and 0.75 × 0.93 is what a company genuinely faces.
   */
  installCostFactor(year: number): number {
    const cut = this.state.rateCut
    const financing = inWindow(cut, year) ? 1 - cut!.investmentDiscount : 1
    return this.subsidyFactor(year) * Math.max(0, financing)
  }

  /** Whether cheap credit is in force in the round being played right now. */
  get rateCutActive(): boolean {
    return inWindow(this.state.rateCut, this.state.currentYear)
  }

  /**
   * What this session's free allocation is derived from — see `CapMechanism.freeAllocation`.
   * The views gate the sector-benchmark fields on this rather than on the mode name, so
   * every benchmark-based regime gets them without `views.ts` enumerating modes.
   */
  get freeAllocationBasis(): 'none' | 'history' | 'benchmark' {
    return this.state.capMode === null ? 'none' : this.mechanism.freeAllocation
  }

  // ---- lobby ----

  addPlayer(name: string, industry: Industry): { player: Player; token: string } {
    this.requirePhase('lobby')
    const trimmed = name.trim()
    if (!trimmed) throw new GameError('BAD_NAME', 'Please enter a name.')
    if (!INDUSTRY_NAMES.includes(industry)) {
      throw new GameError('BAD_INDUSTRY', 'Please pick an industry.')
    }
    this.requireRoom()
    const profile = generateHistoryForIndustry(industry, this.rng, this.state.config.emissions)
    const player: Player = {
      id: `P${this.state.players.length + 1}`,
      name: trimmed.slice(0, this.state.config.session.maxNameLength),
      connected: true,
      score: 0,
      optimalScore: 0,
      investmentGapTotal: 0,
      decisionScore: 0,
      bankedCredits: 0,
      abatementInForce: 0,
      abatementCommitted: 0,
      abatementEmbedded: 0,
      ...profile,
    }
    this.state.players.push(player)
    const token = nanoid()
    this.playerTokens.set(token, player.id)
    return { player, token }
  }

  /** Lobby only: add a backend bot (no socket/token). Emitter archetypes get a real
   * history; pure-trader archetypes get a near-zero one (financial players). */
  addBot(botType: BotType, industry?: Industry): Player {
    this.requirePhase('lobby')
    this.requireRoom()
    const drawn = industry ?? INDUSTRY_NAMES[Math.floor(this.rng.uniform(0, INDUSTRY_NAMES.length))]
    // A market maker sits in its own sector, not an industry. The draw above still runs for it
    // so the seeded stream, and with it every later bot and student, stays where it was.
    const ind: Sector = botType === 'marketMaker' ? MARKET_MAKER_SECTOR : botType === 'noise' ? NOISE_SECTOR : drawn
    const isEmitter = botType === 'compliance' || botType === 'planner' || botType === 'noise'
    let profile = isEmitter
      ? generateHistoryForIndustry(drawn, this.rng, this.state.config.emissions)
      : flatTinyHistory(ind, this.state.config)
    // A noise bot is a SMALL emitter in its own sector (2026-11-13): a flat history at
    // `bots.noise.emission`. The industry history above is still drawn and then replaced, so
    // the seeded stream does not move for anyone added after it.
    if (botType === 'noise') profile = flatHistory(NOISE_SECTOR, this.state.config.bots.noise.emission, this.state.config)
    const n = this.state.players.filter((p) => p.botType === botType).length + 1
    const player: Player = {
      id: `P${this.state.players.length + 1}`,
      name: `${BOT_LABELS[botType]} ${n}`,
      connected: true,
      score: 0,
      optimalScore: 0,
      investmentGapTotal: 0,
      decisionScore: 0,
      bankedCredits: 0,
      abatementInForce: 0,
      abatementCommitted: 0,
      abatementEmbedded: 0,
      isBot: true,
      botType,
      ...profile,
    }
    this.state.players.push(player)
    return player
  }

  /** Lobby only: remove a bot by id (reuses kickPlayer's splice + P# renumber). */
  removeBot(playerId: string) {
    this.requirePhase('lobby')
    const bot = this.state.players.find((p) => p.id === playerId)
    if (!bot || !bot.isBot) throw new GameError('NO_BOT', 'Bot not found.')
    this.kickPlayer(playerId)
  }

  /** Allowed in the lobby AND between years — mode switches take effect next year. */
  setCapMode(mode: CapMode) {
    this.requirePhase('lobby', 'yearSummary')
    this.state.capMode = mode
    // `startYear` derives the class-wide limit from the mode the game opened in, and auctioning's
    // is 0: a game that then moved to grandfathering handed out no free credits at all.
    if (this.state.freeCreditLimit !== null) {
      this.state.freeCreditLimit = this.mechanism.computeFreeCreditLimit(this.state.players, this.state.config)
    }
  }

  updateSettings(settings: {
    penaltyRate?: number
    openingReferenceFraction?: number
    freeCreditRatio?: number
    auctionCapRatio?: number
    capReductionFactor?: number
    applyLRFToGrandfathering?: boolean
    benchmark?: Partial<Record<Industry, number>>
    hybridFreeShare?: Partial<Record<Industry, number>>
    abatement?: Partial<Record<Industry, { a: number; b: number }>>
    reserveEnabled?: boolean
    abatementLifetimeCap?: number
    abatementFixedCost?: number
    marketMakerInvFrac?: number
    borrowingEnabled?: boolean
    borrowLimitFrac?: number | null
    screeningEnabled?: boolean
  }) {
    this.requirePhase('lobby', 'yearSummary')
    // Reject anything this method does not implement.
    //
    // Every branch below is `if (settings.x !== undefined)`, so a key that is not one of
    // them was simply dropped — and the call still acked `ok: true`. A caller tuning a knob
    // the deployed build does not have yet got a success and no effect, which is
    // indistinguishable from the knob not mattering. That cost a full calibration round.
    const KNOWN = new Set([
      'penaltyRate', 'openingReferenceFraction', 'freeCreditRatio', 'auctionCapRatio',
      'capReductionFactor', 'applyLRFToGrandfathering', 'benchmark', 'hybridFreeShare',
      'abatement', 'reserveEnabled', 'abatementLifetimeCap', 'abatementFixedCost',
      'marketMakerInvFrac', 'borrowingEnabled', 'borrowLimitFrac', 'screeningEnabled',
    ])
    const unknown = Object.keys(settings).filter((k) => !KNOWN.has(k))
    if (unknown.length) {
      throw new GameError(
        'BAD_SETTING',
        `Unknown setting${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. ` +
          `This build accepts: ${[...KNOWN].join(', ')}.`,
      )
    }
    if (settings.abatementLifetimeCap !== undefined) {
      const cap = settings.abatementLifetimeCap
      if (!Number.isFinite(cap) || cap < 0 || cap > 1) {
        throw new GameError('BAD_SETTING', 'abatementLifetimeCap must be between 0 and 1.')
      }
      // Binds FUTURE installs only. Lowering it below what somebody has already built does
      // not un-install their capacity or refund them — the money is spent and the kit is
      // in the ground, which is the whole point of calling it permanent.
      this.state.config.abatement.lifetimeCap = Math.round(cap * 100) / 100
    }
    if (settings.abatementFixedCost !== undefined) {
      if (!Number.isFinite(settings.abatementFixedCost) || settings.abatementFixedCost < 0) {
        throw new GameError('BAD_SETTING', 'abatementFixedCost must be a non-negative number.')
      }
      this.state.config.abatement.fixedCostPerTonneBaseline = settings.abatementFixedCost
    }
    if (settings.borrowingEnabled !== undefined) {
      if (typeof settings.borrowingEnabled !== 'boolean') {
        throw new GameError('BAD_SETTING', 'borrowingEnabled must be true or false.')
      }
      this.state.config.market.borrowing.enabled = settings.borrowingEnabled
    }
    if (settings.screeningEnabled !== undefined) {
      if (typeof settings.screeningEnabled !== 'boolean') {
        throw new GameError('BAD_SETTING', 'screeningEnabled must be true or false.')
      }
      this.state.config.screening.enabled = settings.screeningEnabled
    }
    if (settings.borrowLimitFrac !== undefined) {
      const v = settings.borrowLimitFrac
      // null = no limit; otherwise a share of next year's share, 0 … 10.
      if (v !== null && (!Number.isFinite(v) || v < 0 || v > 10)) {
        throw new GameError('BAD_SETTING', 'borrowLimitFrac must be between 0 and 10, or empty for no limit.')
      }
      this.state.config.market.borrowing.limitFrac = v === null ? null : Math.round(v * 1000) / 1000
    }
    if (settings.penaltyRate !== undefined) {
      if (!Number.isFinite(settings.penaltyRate) || settings.penaltyRate < 0) {
        throw new GameError('BAD_SETTING', 'penaltyRate must be a non-negative number.')
      }
      this.state.config.market.penaltyRate = round1(settings.penaltyRate)
    }
    if (settings.openingReferenceFraction !== undefined) {
      const v = settings.openingReferenceFraction
      // Capped at 1: an opening anchor above the fine would seed every bot with a reference
      // no rational agent would ever pay, and year one would open above its own ceiling.
      if (!Number.isFinite(v) || v <= 0 || v > 1) {
        throw new GameError('BAD_SETTING', 'openingReferenceFraction must be in (0, 1].')
      }
      this.state.config.market.openingReferenceFraction = Math.round(v * 1000) / 1000
    }
    if (settings.freeCreditRatio !== undefined) {
      const v = settings.freeCreditRatio
      if (!Number.isFinite(v) || v < 0) {
        throw new GameError('BAD_SETTING', 'freeCreditRatio must be a non-negative number.')
      }
      this.state.config.allocation.freeCreditRatio = Math.round(v * 1000) / 1000
      // The class-wide limit is derived once at startYear, so a change made between years
      // would otherwise be stored and never applied. Recompute it here when the game is
      // already under way; it takes effect at the next year open, exactly like the
      // benchmark table and the reduction factor.
      if (this.state.freeCreditLimit !== null) {
        this.state.freeCreditLimit = this.mechanism.computeFreeCreditLimit(
          this.state.players,
          this.state.config,
        )
      }
    }
    if (settings.applyLRFToGrandfathering !== undefined) {
      this.state.config.allocation.applyLRFToGrandfathering = !!settings.applyLRFToGrandfathering
    }
    if (settings.marketMakerInvFrac !== undefined) {
      const v = settings.marketMakerInvFrac
      // Bounded well under 1: the target is a share of everything in circulation, and a
      // maker chasing most of the pool is the hoarding failure the incremental-bid fix
      // exists to prevent, not a liquidity setting.
      if (!Number.isFinite(v) || v < 0 || v > 0.9) {
        throw new GameError('BAD_SETTING', 'marketMakerInvFrac must be between 0 and 0.9.')
      }
      this.state.config.bots.marketMaker.invFrac = Math.round(v * 1000) / 1000
    }
    if (settings.reserveEnabled !== undefined) {
      // The pot is sized at year open regardless, so this is a pure on/off — a teacher can
      // play the same year with and without the ceiling and compare. It switches the POT only:
      // the ladder above the fine (`reserve.openLadder`) keeps running (2026-11-16).
      this.state.config.allocation.reserve.enabled = !!settings.reserveEnabled
    }
    if (settings.auctionCapRatio !== undefined) {
      if (!Number.isFinite(settings.auctionCapRatio) || settings.auctionCapRatio < 0) {
        throw new GameError('BAD_SETTING', 'auctionCapRatio must be a non-negative number.')
      }
      this.state.config.allocation.auctionCapRatio = round1(settings.auctionCapRatio)
    }
    // Reduction factor needs finer precision than 1 dp (0.97 must not round to 1.0).
    if (settings.capReductionFactor !== undefined) {
      const v = settings.capReductionFactor
      if (!Number.isFinite(v) || v <= 0 || v > 1) {
        throw new GameError('BAD_SETTING', 'capReductionFactor must be in (0, 1].')
      }
      this.state.config.allocation.capReductionFactor = Math.round(v * 1000) / 1000
      // Typing a factor MEANS a flat factor. The shipped config carries a decelerating
      // `capReductionSchedule`, and a schedule wins wherever both exist — so without this an
      // instructor could set this field on the host panel, see it accepted, and watch the cap
      // keep following the schedule instead. Same silent-drop as the unknown-key case above.
      this.state.config.allocation.capReductionSchedule = []
    }
    if (settings.benchmark) {
      for (const [industry, value] of Object.entries(settings.benchmark)) {
        if (value === undefined) continue
        if (!Number.isFinite(value) || value < 0) {
          throw new GameError('BAD_SETTING', `benchmark for ${industry} must be non-negative.`)
        }
        this.state.config.allocation.benchmark[industry as Industry] = round1(value)
      }
    }
    if (settings.hybridFreeShare) {
      for (const [industry, value] of Object.entries(settings.hybridFreeShare)) {
        if (value === undefined) continue
        // Bounded at 1: the share multiplies the sector benchmark, so above 1 it would issue
        // more free credits than the benchmark it is supposed to be a fraction of — and,
        // because the free allocation is deducted from the auction pool, it would empty the
        // auction from a field that reads like a percentage.
        if (!Number.isFinite(value) || value < 0 || value > 1) {
          throw new GameError(
            'BAD_SETTING',
            `hybridFreeShare for ${industry} must be between 0 and 1.`,
          )
        }
        // Finer than 1dp: 0.05 is a meaningful share and would round to 0.1.
        this.state.config.allocation.hybridFreeShare[industry as Industry] =
          Math.round(value * 1000) / 1000
      }
    }
    if (settings.abatement) {
      for (const [industry, coeff] of Object.entries(settings.abatement)) {
        if (!coeff) continue
        if (!Number.isFinite(coeff.a) || coeff.a < 0 || !Number.isFinite(coeff.b) || coeff.b < 0) {
          throw new GameError('BAD_SETTING', `abatement for ${industry} must be non-negative.`)
        }
        // The host panel only edits the linear MAC. A scenario may have swapped the
        // sector onto another curve, whose params these numbers would not describe.
        const current = this.state.config.abatement.sectors[industry as Industry]
        if (current.model !== 'linear') {
          throw new GameError(
            'BAD_SETTING',
            `abatement for ${industry} uses the "${current.model}" model, which the host panel cannot edit.`,
          )
        }
        this.state.config.abatement.sectors[industry as Industry] = {
          model: 'linear',
          params: { a: round1(coeff.a), b: round1(coeff.b) },
        }
      }
    }
  }

  kickPlayer(playerId: string) {
    this.requirePhase('lobby')
    const index = this.state.players.findIndex((p) => p.id === playerId)
    if (index === -1) throw new GameError('NO_PLAYER', 'Player not found.')
    this.state.players.splice(index, 1)
    for (const [token, id] of this.playerTokens) {
      if (id === playerId) this.playerTokens.delete(token)
    }
    // Re-number so ids always match join order P1..PN (lobby only, nothing allocated yet)
    this.state.players.forEach((p, i) => {
      const newId = `P${i + 1}`
      if (p.id !== newId) {
        for (const [token, id] of this.playerTokens) {
          if (id === p.id) this.playerTokens.set(token, newId)
        }
        p.id = newId
      }
    })
  }

  // ---- phase transitions (host-driven) ----

  startYear() {
    this.requirePhase('lobby')
    if (this.state.players.length === 0) {
      throw new GameError('NO_PLAYERS', 'No players have joined yet.')
    }
    const mechanism = this.mechanism
    if (!mechanism.implemented) {
      throw new GameError(
        'MECHANISM_PENDING',
        `The "${this.state.capMode}" mechanism is not implemented yet — allocation details are pending from the game designer. Switch to grandfathering to play now.`,
      )
    }
    this.state.freeCreditLimit = mechanism.computeFreeCreditLimit(
      this.state.players,
      this.state.config,
    )
    this.openYear(this.state.config.emissions.firstGameYear)
  }

  private openYear(year: number) {
    const mechanism = this.mechanism
    if (!mechanism.implemented) {
      throw new GameError(
        'MECHANISM_PENDING',
        `The "${this.state.capMode}" mechanism is not implemented yet — allocation details are pending from the game designer. Switch back to grandfathering to continue.`,
      )
    }
    this.state.currentYear = year
    // The one-year lag, in two lines. Capacity paid for during the year just gone comes
    // online now; what was in force is now what the last realized emission already has
    // baked into it. `openYear` is the ONLY place `abatementInForce` moves, so nothing a
    // player does during a year can shorten the wait.
    for (const player of this.state.players) {
      player.abatementEmbedded = player.abatementInForce
      player.abatementInForce = player.abatementCommitted
    }
    const allocationConfig = this.allocationConfig(year)
    const freeAllocation = mechanism.allocate(
      this.state.players,
      year,
      this.state.freeCreditLimit!,
      allocationConfig,
    )
    // The primary supply, if this mechanism sells one at all. Only auctioning does
    // today; the free-allocation modes issue nothing beyond the allocation above, so
    // the total in circulation is fixed and the market only redistributes it.
    const pool = mechanism.poolFor(
      this.state.players,
      year,
      allocationConfig,
      this.totalBaseline(),
    )
    // Carry each company's banked surplus / make-good debt into this year's holdings.
    const carriedIn = Object.fromEntries(
      this.state.players.map((p) => [p.id, round1(p.bankedCredits)]),
    )
    const record: YearRecord = {
      year,
      freeAllocation,
      regulatorGranted: {},
      regulatorPool: pool,
      carriedIn,
      realized: {},
      // Fixed for the round the moment it opens, and re-stamped only if the instructor
      // declares or lifts a crisis before this year's emissions are drawn. Read back by
      // `plannedFor`, so a settled year can always explain the level it was drawn at.
      emissionFactor: this.emissionFactorFor(year),
      ...(this.state.nuclearClosure ? { sectorEmissionFactor: this.sectorFactors(year) } : {}),
      orders: [],
      trades: [],
      // Not empty, and not reset: capacity is permanent, so the year opens with whatever
      // has come online. `abatementInstalled`/`abatementSpend` record only what is newly
      // bought during this year.
      abatement: Object.fromEntries(
        this.state.players.map((p) => [p.id, p.abatementInForce]),
      ),
      abatementInstalled: {},
      abatementSpend: {},
      auctionBid: {},
      auctionPrice: null,
      primaryPrice: null,
      settlement: null,
      optimalCost: {},
      investmentGap: {},
      decisionCost: {},
      netPosition: {},
      // Cost containment reserve: sized once, from the shortfall this year opens with.
      // `issuance` matches circulatingCap()'s definition (free + pool) so the two agree.
      reservePot: reservePot(
        this.state.config.allocation.reserve,
        reserveBase(
          this.state.config.allocation.reserve,
          // `plannedEmission`, not `expectedEmission`: capacity that came online this
          // morning has already cut the need the reserve is sizing itself against.
          round1(
            this.state.players.reduce((s, p) => s + this.plannedFor(p, year), 0),
          ),
          round1(Object.values(freeAllocation).reduce((a, b) => a + b, 0) + pool),
        ),
      ),
      reserveReleased: 0,
      reserveCommitted: 0,
      reserveRevenue: 0,
      reserveRecurringDone: false,
      reserveLadderRungs: 0,
    }
    record.primaryPrice = mechanism.primaryPrice(record, this.state.config, this.openingReference())
    this.seedTraderBots(record, mechanism.usesAuction)
    this.resolveBorrowing(this.state.years[year - 1], { record, pool, allocation: freeAllocation })
    this.state.years[year] = record
    this.state.phase = 'cap'
  }

  /**
   * Pure-trader bots get no free allocation, so under a mode with no primary auction
   * they would have nothing to quote asks against (shorting is not allowed) and the
   * book would be one-sided. Sell them an opening inventory at the reference price —
   * the same way they fund their book at the auction — so their P&L stays comparable
   * to a student's. Only in the first game year; after that they carry inventory
   * through `bankedCredits` like everyone else.
   */
  private seedTraderBots(record: YearRecord, usesAuction: boolean) {
    // Under auctioning the seed cannot be handed out here: `closeCapStage` REPLACES
    // `regulatorGranted` with the auction result, so anything written now is discarded a
    // moment later. `seedTradersAfterAuction` does it on the other side of the clearing.
    if (usesAuction || record.year !== this.state.config.emissions.firstGameYear) return
    if (!(record.primaryPrice && record.primaryPrice > 0)) return
    const classFree = Object.values(record.freeAllocation).reduce((a, b) => a + b, 0)
    for (const player of this.state.players) {
      if (!isPureTrader(player)) continue
      const { marketMakerFrac, speculatorFlat } = this.state.config.bots.seed
      const seed = player.botType === 'marketMaker' ? marketMakerFrac * classFree : speculatorFlat
      if (seed > 0) record.regulatorGranted[player.id] = round1(seed)
    }
  }

  /**
   * The same opening book, for auctioning — added AFTER the auction has cleared so it
   * survives, and ON TOP of whatever the trader won there.
   *
   * Sized off everything issued this year — the auction pool PLUS the free allocation —
   * and priced at the clearing price by the settlement that follows, so the trader buys its
   * book rather than being given one.
   *
   * The pool alone would be the wrong base under a regime that auctions only the residual
   * cap: the maker's target inventory is a share of what is in circulation, and half the
   * circulation would be invisible to it. Under auctioning the free allocation is zero, so
   * this is the same number it always was.
   */
  private seedTradersAfterAuction(record: YearRecord) {
    const { marketMakerFrac, speculatorFlat, underAuction } = this.state.config.bots.seed
    if (!underAuction || record.year !== this.state.config.emissions.firstGameYear) return
    const issued = round1(
      record.regulatorPool + Object.values(record.freeAllocation).reduce((a, b) => a + b, 0),
    )
    for (const player of this.state.players) {
      if (!isPureTrader(player)) continue
      const seed = player.botType === 'marketMaker' ? marketMakerFrac * issued : speculatorFlat
      if (seed > 0) {
        record.regulatorGranted[player.id] = round1(
          (record.regulatorGranted[player.id] ?? 0) + seed,
        )
      }
    }
  }

  closeCapStage() {
    this.requirePhase('cap')
    const record = this.currentYearRecord()!
    if (this.mechanism.usesAuction) {
      // Sealed-bid uniform-price auction: highest bidders win the fixed supply,
      // everyone pays the single clearing price.
      // The reserve tracks the market: a fraction of the previous round's closing price, so
      // the auction cannot print far below where the book is actually trading.
      const reserve = round1(
        this.openingReference() * this.state.config.allocation.auctionReserveFrac,
      )
      const { clearingPrice, awarded } = clearAuction(
        record.auctionBid,
        record.regulatorPool,
        reserve,
      )
      record.regulatorGranted = awarded
      record.auctionPrice = clearingPrice
      record.primaryPrice = clearingPrice
      this.seedTradersAfterAuction(record)
    }
    // Grandfathering/benchmarking: free allocation is all that's issued (already
    // applied in openYear) — nothing else happens at the cap close.
    // Emissions are NOT realized here — players trade against their expected mean;
    // the actual realization happens at year end (closeTrade).
    this.state.phase = 'reveal'
  }

  openTrade() {
    this.requirePhase('reveal')
    this.state.phase = 'trade'
    this.marketOpenedAt = Date.now()
  }

  /** How much longer the auction's result stays on screen; null when it is not showing. */
  auctionResultMs(now = Date.now()): number | null {
    if (this.state.phase !== 'trade' || this.auctionResultUntil === null) return null
    return this.auctionResultUntil > now ? this.auctionResultUntil - now : null
  }

  closeTrade() {
    this.requirePhase('trade', 'reveal')
    const record = this.currentYearRecord()!
    // Realization happens now, at year end: each company's actual emission is
    // drawn from its own distribution around the expected mean it planned against.
    // `realizeYear` draws around `expected × (1 − r)` where `expected` is last year's
    // realized, so it must be handed the INCREMENT, never the standing level — otherwise a
    // company holding 50% capacity would be cut 50% again every year and emit 3% of its
    // baseline by year five. See `incrementalFraction`.
    record.realized = realizeYear(
      this.state.players,
      this.rng,
      record.year,
      Object.fromEntries(
        this.state.players.map((p) => [
          p.id,
          incrementalFraction(p.abatementInForce, p.abatementEmbedded),
        ]),
      ),
      this.state.config.emissions.volatility,
      // The demand shocks, taken from the record rather than recomputed, so the draw is
      // centred on exactly the number `plannedFor` has been telling the class all round.
      (p) => record.emissionFactor * (forSector(record.sectorEmissionFactor ?? {}, p.industry) ?? 1),
    )
    for (const player of this.state.players) {
      player.emissions[record.year] = record.realized[player.id]
    }
    const held: Record<string, number> = {}
    const purchaseCost: Record<string, number> = {}
    const sellIncome: Record<string, number> = {}
    const abateCost: Record<string, number> = {}
    const optimal: Record<string, number> = {}
    const investGap: Record<string, number> = {}
    const decisionCost: Record<string, number> = {}
    const { penaltyRate } = this.state.config.market
    // Whatever went into regulatorGranted was sold at this price: the auction
    // clearing price, or the reference price for the trader-bot seed. 0 for free credits.
    const capPrice = record.primaryPrice ?? 0
    // The market's volume-weighted average price is the reference for the optimum
    // benchmark. With no trades, fall back to the auction price, then to the last
    // discovered price (the free-allocation modes have no auction), then the penalty.
    const refPrice =
      buildMarketView(record.orders, record.trades).vwap ??
      (record.auctionPrice || this.previousMarketPrice() || penaltyRate)
    // Borrowing: a company that kept the option selected is not fined for its shortfall now —
    // it waits for next year's share, which is only known when next year opens
    // (`resolveBorrowing`). Without the option, or with borrowing off, it is fined now.
    const borrowing = this.borrowingEnabled
    const defers = (p: Player) => borrowing && !isPureTrader(p) && this.borrowOptedIn(p.id)
    const waiting: Record<string, number> = {}
    const pending: NonNullable<YearRecord['borrowPending']> = {}
    for (const player of this.state.players) {
      held[player.id] = this.creditsHeld(player.id)
      const { buyCash, sellCash } = tradedCash(record.trades, player.id)
      const capCost = round1((record.regulatorGranted[player.id] ?? 0) * capPrice)
      purchaseCost[player.id] = round1(capCost + buyCash)
      sellIncome[player.id] = sellCash
      // What the company was charged for capacity bought DURING this year — computed at
      // install (a per-step fee cannot be reconstructed from the levels afterwards) and
      // banked in the record until here, the only place `player.score` moves.
      const abateSpend = round1(record.abatementSpend[player.id] ?? 0)
      abateCost[player.id] = abateSpend
      // What the company received without paying for it — and ONLY that.
      //
      // Not `regulatorGranted`: anything won at the auction was bought, at `capPrice`.
      // Not a banked SURPLUS either, for exactly the same reason — a company banks credits
      // because it bought them last year, so crediting them here hands the benchmark an
      // asset it never paid for. That was the remaining half of the same defect: a player
      // who stocked up cheaply in a rising market was charged for the purchase in the year
      // they made it, and then measured against a benchmark that was given the identical
      // stock for nothing in the year they used it. Measured on a four-round game, undoing
      // it moved one company from 30th to 1st without any other change.
      //
      // A make-good DEBT is different and still carries: the company really does owe those
      // tonnes, and a benchmark pretending otherwise would punish the same debt a third
      // time, after the fine and the obligation itself.
      const endowment = round1(
        (record.freeAllocation[player.id] ?? 0) +
          Math.min(0, record.carriedIn[player.id] ?? 0),
      )
      // This year's emissions are already fixed — capacity was bought a year ago — so the
      // benchmark scores the cover decision alone, and the sunk spend passes through both
      // sides identically. See `optimalYearCost`: this half measures trading skill; the
      // investment decision taken DURING this year is scored separately below.
      // `capPrice` is offered as a cover source only where the mechanism actually ran an
      // auction a student could bid into. Under the free-allocation modes it holds the
      // trader-bot seed price, which nobody else could buy at.
      optimal[player.id] = optimalYearCost(
        this.plannedFor(player, record.year), endowment, abateSpend, refPrice,
        this.usesAuction ? capPrice : undefined,
      )
      // The investment decision, judged against the payback rule at the price that was on
      // screen while it was being taken — `refPrice` is this year's discovered price, and
      // the step it is compared to came online for NEXT year. `record.abatement` holds what
      // was committed when the year opened, so the difference is exactly this year's step.
      // The ledger with the dice removed: the same money, but the shortfall measured against
      // the emission that was planned for rather than the one that was drawn. See
      // `Player.decisionScore` — this is what the leaderboard scores.
      const plannedShort = Math.max(0, this.plannedFor(player, record.year) - held[player.id])
      // Whatever of it the company borrows is not fined — but it is owed, so the ledger values
      // it at this year's reference price, the price the benchmark covers those tonnes at.
      // Borrowing then never beats the benchmark (the tonnes are not free, not even in the
      // final year), and its whole advantage is the fine it avoids. Next year the debt sits in
      // both the company's holdings and the benchmark's endowment, so it cancels there.
      // How much is borrowed is only known when next year opens: until then all of it is
      // valued as borrowed, and `resolveBorrowing` charges the fine on what was not.
      const deferred = defers(player)
      decisionCost[player.id] = round1(
        abateSpend + purchaseCost[player.id] - sellIncome[player.id] +
          plannedShort * (deferred ? refPrice : penaltyRate) + (record.carriedDecision?.[player.id] ?? 0),
      )
      const short = Math.max(0, (record.realized[player.id] ?? 0) - held[player.id])
      if (deferred && short > 0) {
        waiting[player.id] = short
        pending[player.id] = {
          short: round1(short),
          plannedShort: round1(plannedShort),
          planned: this.plannedFor(player, record.year),
          refPrice,
          penaltyRate,
        }
      }
      // A market maker has no production and no abatement curve, so no investment to judge.
      const spec = forSector(this.state.config.abatement.sectors, player.industry)
      investGap[player.id] = !spec ? 0 : investmentGap({
        spec,
        price: refPrice,
        unabated: this.unabatedFor(player, record.year),
        committedBefore: record.abatement[player.id] ?? 0,
        committedAfter: player.abatementCommitted,
        actualCost: abateSpend,
        // The ceiling the company actually faced this round, not the lifetime one. Scoring
        // the step against a target the rules forbade would charge every player for the
        // per-round limit — an investment gap nobody could have closed.
        lifetimeCap: this.roundAbatementCeiling(player.id, record.year),
        fixedCost: this.abatementFixedCost(player.id),
        horizon: this.state.config.abatement.investmentHorizon,
        // The rule is priced at whatever the company itself faced this round — every
        // discount in force, announced or not. A covert one the benchmark could not see
        // would read a company that correctly took it as having over-invested.
        costFactor: this.installCostFactor(record.year),
      })
    }
    if (borrowing) {
      // Decided now for everyone with nothing waiting: nothing borrowed. The rest when next year opens.
      record.borrowed = Object.fromEntries(this.state.players.filter((p) => !(p.id in pending)).map((p) => [p.id, 0]))
      if (Object.keys(pending).length) record.borrowPending = pending
    }
    const { settlement } = settleYear(
      record.realized, held, purchaseCost, sellIncome, abateCost, { penaltyRate }, waiting,
      record.carriedPenalty ?? {},
    )
    record.settlement = settlement
    // Kept on the record so a completed year can still explain its own score.
    record.optimalCost = optimal
    record.investmentGap = investGap
    record.decisionCost = decisionCost
    record.netPosition = computeNetPositions(record.realized, held)
    for (const player of this.state.players) {
      player.score = round1(player.score + (settlement[player.id]?.yearCost ?? 0))
      player.optimalScore = round1(player.optimalScore + (optimal[player.id] ?? 0))
      player.investmentGapTotal = round1(
        player.investmentGapTotal + (investGap[player.id] ?? 0),
      )
      player.decisionScore = round1(player.decisionScore + (decisionCost[player.id] ?? 0))
      // EU-ETS carry: the year's net position rolls forward — surplus is banked, an uncovered
      // shortfall becomes a make-good debt (borrowed or fined, it is owed). It adjusts next
      // year's holdings via carriedIn.
      player.bankedCredits = round1((held[player.id] ?? 0) - (record.realized[player.id] ?? 0))
    }
    // The stock ledger folds the whole year in now (whether or not screening is on, so switching
    // it on later still sees the past), before the screen reads it.
    this.state.stockBooks = replayStockYear(this.state.stockBooks, this.stockCompanies(record), record.trades, record.confiscations ?? [])
    this.state.stockBooksYear = record.year
    this.screenSettledRound(record)
    this.state.phase = 'yearSummary'
  }

  advanceYear() {
    this.requirePhase('yearSummary')
    this.requireNoReferendum()
    this.openYear(this.state.currentYear + 1)
  }

  // ---- the borrowing referendum ----

  /** The referendum still talking or voting, if there is one. */
  get activeReferendum(): Referendum | null {
    const r = this.state.referendum
    return r && r.stage !== 'closed' ? r : null
  }

  private requireNoReferendum() {
    if (this.activeReferendum) {
      throw new GameError('REFERENDUM_OPEN', 'A referendum is running — wait for the vote to close.')
    }
  }

  /** Companies that may vote: everyone with emissions. */
  referendumVoters(): string[] {
    return this.state.players.filter(canVote).map((p) => p.id)
  }

  /**
   * Put a borrowing cap to the class, in a year summary: talk for `chatSeconds`, then vote for
   * `voteSeconds` (`referendumTick` moves the stages on the clock). If it passes, from the next
   * round no company may borrow more than `frac` × its planned emission. A 0-second chat opens
   * the vote at once; a 0-second vote stays open until `closeReferendum` (the training world
   * casts every vote, then closes it).
   */
  openReferendum(opts: { frac?: number; chatSeconds?: number; voteSeconds?: number } = {}, now = Date.now()): Referendum {
    this.requirePhase('yearSummary')
    if (!this.borrowingEnabled) {
      throw new GameError('WRONG_MODE', 'Borrowing is switched off in this session.')
    }
    this.requireNoReferendum()
    const cfg = this.state.config.market.referendum
    const frac = opts.frac ?? cfg.borrowLimitFrac
    const chatSeconds = opts.chatSeconds ?? cfg.chatSeconds
    const voteSeconds = opts.voteSeconds ?? cfg.voteSeconds
    if (!Number.isFinite(frac) || frac < 0 || frac > 1) {
      throw new GameError('BAD_REFERENDUM', 'The borrowing cap must be between 0% and 100% of emissions.')
    }
    for (const seconds of [chatSeconds, voteSeconds]) {
      if (!Number.isFinite(seconds) || seconds < 0 || seconds > 600) {
        throw new GameError('BAD_REFERENDUM', 'Chat and vote times must be between 0 and 600 seconds.')
      }
    }
    const year = this.state.currentYear
    this.state.referendum = {
      id: (this.state.referendum?.id ?? 0) + 1,
      year,
      proposal: { kind: 'borrowLimit', frac },
      stage: 'chat',
      chatSeconds,
      voteSeconds,
      stageEndsAt: now + chatSeconds * 1000,
      chat: [],
      votes: {},
      result: null,
      appliesFrom: year + 1,
    }
    if (chatSeconds === 0) this.startVote(now)
    return this.state.referendum
  }

  private startVote(now: number) {
    const r = this.state.referendum!
    r.stage = 'vote'
    r.stageEndsAt = now + r.voteSeconds * 1000
  }

  /** A line in the referendum chat, from a player or from the host ('host'). Open only while talking. */
  postChat(from: string, text: string, now = Date.now()) {
    const r = this.activeReferendum
    if (!r || r.stage !== 'chat') throw new GameError('CHAT_CLOSED', 'The chat is open only before the vote.')
    const clean = String(text ?? '').trim()
    if (!clean) throw new GameError('BAD_CHAT', 'Write something first.')
    if (clean.length > CHAT_MAX_CHARS) throw new GameError('BAD_CHAT', `Keep it under ${CHAT_MAX_CHARS} characters.`)
    let name = 'Regulator'
    if (from !== 'host') {
      const player = this.getPlayer(from)
      if (!player) throw new GameError('NO_PLAYER', 'Player not found.')
      name = player.name
    }
    const last = [...r.chat].reverse().find((m) => m.from === from)
    if (last && now - last.at < CHAT_MIN_GAP_MS) {
      throw new GameError('TOO_FAST', 'Wait a moment before sending another message.')
    }
    r.chat.push({ id: (r.chat[r.chat.length - 1]?.id ?? 0) + 1, from, name, text: clean, at: now })
    if (r.chat.length > CHAT_KEEP) r.chat.splice(0, r.chat.length - CHAT_KEEP)
  }

  /** A company's vote; it may change its mind until the vote closes. */
  castVote(playerId: string, choice: VoteChoice) {
    const r = this.activeReferendum
    if (!r || r.stage !== 'vote') throw new GameError('VOTE_CLOSED', 'Voting is not open.')
    const player = this.getPlayer(playerId)
    if (!player || !canVote(player)) throw new GameError('NO_VOTE', 'This company has no vote.')
    if (choice !== 'yes' && choice !== 'no') throw new GameError('BAD_VOTE', 'Vote yes or no.')
    r.votes[playerId] = choice
  }

  /**
   * Votes for every one of `playerIds` that may vote and has not, by the shared rule
   * (`ruleVote`: drawn at a chance weighted from its borrowing history and its installed
   * abatement, `market.referendum`). What bots, simulated students and RL agents do — they vote,
   * they do not chat. True if anyone voted.
   */
  castRuleVotes(playerIds: readonly string[]): boolean {
    const r = this.activeReferendum
    if (!r || r.stage !== 'vote') return false
    const voters = new Set(this.referendumVoters())
    const cfg = this.state.config.market.referendum
    const rule = {
      frac: r.proposal.frac,
      weights: cfg.ruleWeights,
      borrowingSpread: cfg.borrowingSpread,
      abatementPivot: cfg.abatementPivot,
    }
    let voted = false
    for (const id of playerIds) {
      if (!voters.has(id) || r.votes[id] !== undefined) continue
      r.votes[id] = ruleVote(this.state, id, rule, voteDraw(this.state.seed, r.id, id))
      voted = true
    }
    return voted
  }

  /** Moves the referendum on its clock. True when something changed (the screens need a push). */
  referendumTick(now = Date.now()): boolean {
    const r = this.activeReferendum
    if (!r || r.stageEndsAt === null || now < r.stageEndsAt) return false
    if (r.stage === 'chat') {
      this.startVote(now)
      return true
    }
    if (r.voteSeconds === 0) return false
    this.closeReferendum()
    return true
  }

  /** Counts the votes; a pass sets the borrowing cap from the next round on. */
  closeReferendum(): Referendum | null {
    const r = this.activeReferendum
    if (!r) return null
    r.result = tally(r, this.referendumVoters())
    r.stage = 'closed'
    r.stageEndsAt = null
    if (r.result.approved && r.proposal.kind === 'borrowLimit') {
      this.state.borrowLimitRule = { frac: r.proposal.frac, fromYear: r.appliesFrom }
    }
    return r
  }

  /** Marks the room as alive right now. Called from every socket entry point. */
  touch() {
    this.lastActivity = Date.now()
  }

  endGame() {
    this.requireNoReferendum()
    // A shortfall still waiting for next year's share has none to borrow from: fined in full.
    this.resolveBorrowing(this.currentYearRecord() ?? undefined, null)
    // The carry closes ASYMMETRICALLY, and deliberately so.
    //
    // A leftover SURPLUS is stranded: unsold allowances are simply worth nothing when the
    // scheme ends. They used to be cashed out at the final market price, which made
    // hoarding riskless — you could corner the market, never sell, and still be paid out
    // in full at the end. Worse, `finalReferencePrice` falls back to the PENALTY when no
    // year ever traded, so a dead market monetized inventory at the highest price in the
    // game. Stranding it is what makes an unsold position a real position: if you want the
    // value, you have to find a buyer while the market is open.
    //
    // A leftover DEBT still settles. An obligation does not expire just because the game
    // stopped: the company was fined each year it was short AND still owes the tonnes.
    // Letting the debt evaporate here would make defaulting in the final years free, which
    // is the opposite of the lesson — and would hand the win to whoever defaulted last.
    const finalPrice = this.finalReferencePrice()
    for (const player of this.state.players) {
      if (player.bankedCredits < 0) {
        player.score = round1(player.score - player.bankedCredits * finalPrice)
      }
      // Kept, not zeroed: the final screen should show what was left stranded or owed.
    }
    this.state.phase = 'ended'
    this.endedAt = Date.now()
  }

  /** Most recent completed year's market VWAP; falls back to auction price / penalty. */
  private finalReferencePrice(): number {
    const completed = Object.values(this.state.years)
      .filter((y) => Object.keys(y.realized).length > 0)
      .sort((a, b) => b.year - a.year)
    for (const y of completed) {
      const vwap = buildMarketView(y.orders, y.trades).vwap
      if (vwap !== null) return vwap
      if (y.auctionPrice) return y.auctionPrice
    }
    return this.state.config.market.penaltyRate
  }

  // ---- player actions ----

  /**
   * Cap stage under a mechanism with a primary auction: submit a sealed bid
   * (quantity + max price per credit). Resolved by a uniform-price auction when the
   * cap stage closes.
   */
  submitBid(playerId: string, qty: number, price: number) {
    this.requirePhase('cap')
    if (!this.mechanism.usesAuction) {
      throw new GameError('WRONG_MODE', 'This mode has no cap-stage auction to bid into.')
    }
    if (!Number.isFinite(qty) || qty < 0) {
      throw new GameError('BAD_BID', 'Bid quantity must be a non-negative number.')
    }
    if (!Number.isFinite(price) || price < 0) {
      throw new GameError('BAD_BID', 'Bid price must be a non-negative number.')
    }
    const record = this.currentYearRecord()!
    record.auctionBid[playerId] = { qty: round1(qty), price: round1(price) }
  }

  /**
   * Cap stage: submit a SWEEP — several steps of (quantity, max price), e.g. 100 at up to 10
   * and 100 more at up to 30. Replaces any earlier bid. The auction itself is unchanged: each
   * step is ranked with everyone else's, and every credit won is paid at the one clearing
   * price. Steps at the same price are merged; a one-step sweep is stored as a plain bid.
   */
  submitSweep(playerId: string, steps: { qty: number; price: number }[]) {
    this.requirePhase('cap')
    if (!this.mechanism.usesAuction) {
      throw new GameError('WRONG_MODE', 'This mode has no cap-stage auction to bid into.')
    }
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > MAX_SWEEP_STEPS) {
      throw new GameError('BAD_BID', `A sweep has 1 to ${MAX_SWEEP_STEPS} steps.`)
    }
    const byPrice = new Map<number, number>()
    for (const step of steps) {
      const qty = Number(step?.qty)
      const price = Number(step?.price)
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new GameError('BAD_BID', 'Every step needs a quantity above zero.')
      }
      if (!Number.isFinite(price) || price < 0) {
        throw new GameError('BAD_BID', 'Every step needs a non-negative price.')
      }
      const p = round1(price)
      byPrice.set(p, round1((byPrice.get(p) ?? 0) + qty))
    }
    const merged = [...byPrice].map(([price, qty]) => ({ qty, price })).sort((a, b) => b.price - a.price)
    const record = this.currentYearRecord()!
    record.auctionBid[playerId] =
      merged.length === 1
        ? merged[0]
        : { qty: round1(merged.reduce((a, b) => a + b.qty, 0)), price: merged[0].price, steps: merged }
  }

  /**
   * Trade stage: place a limit order in the order book. Matches immediately
   * against crossing orders (continuous double auction); the rest rests in the
   * book. No shorting — a sell order can't exceed credits held minus open asks.
   */
  placeOrder(playerId: string, side: OrderSide, qty: number, price: number) {
    this.requirePhase('trade')
    if (side !== 'buy' && side !== 'sell') throw new GameError('BAD_ORDER', 'Invalid side.')
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new GameError('BAD_ORDER', 'Quantity must be a positive number.')
    }
    if (!Number.isFinite(price) || price <= 0) {
      throw new GameError('BAD_ORDER', 'Price must be a positive number.')
    }
    // Deliberately NO price ceiling here, and `penaltyRate` is NOT one either.
    //
    // Paying the fine does not discharge the obligation: an uncovered tonne is penalised
    // AND carried into next year as a make-good debt (see shared/engine/settlement.ts and
    // the carry into `bankedCredits` below). Defaulting therefore costs the fine *plus*
    // buying the same tonne later, so a rational firm's willingness to pay sits ABOVE
    // `penaltyRate`, not at it. Clamping orders to the penalty would forbid a trade that
    // is genuinely worth making. Where the ceiling actually falls is for the market to
    // discover — and for the simulator to measure.
    const record = this.currentYearRecord()!
    const roundedQty = round1(qty)
    if (side === 'sell') {
      const capacity = round1(this.creditsHeld(playerId) - openSellRemaining(record.orders, playerId))
      if (roundedQty > capacity) {
        throw new GameError(
          'INSUFFICIENT_CREDITS',
          `You can offer at most ${capacity} credits (held minus your open asks) — no shorting.`,
        )
      }
    }
    this.submitOrder(playerId, side, roundedQty, price)
    // After matching, so the reserve reacts to the price that was just discovered rather
    // than to a stale one. Not inside submitOrder: releaseReserve calls that, and this
    // would recurse.
    this.maybeReleaseReserve()
  }

  /**
   * Build an order, match it, and book any reserve fills. The mechanical half of
   * `placeOrder`, split out so the reserve can reach it without the no-shorting gate —
   * `creditsHeld(RESERVE_ID)` is 0 and turns negative after the first fill, so the gate
   * would reject every reserve ask forever.
   */
  private submitOrder(playerId: string, side: OrderSide, qty: number, price: number) {
    const record = this.currentYearRecord()!
    this.orderSeq += 1
    const order: Order = {
      id: nanoid(8),
      playerId,
      side,
      qty,
      remaining: qty,
      price: round1(price),
      status: 'open',
      seq: this.orderSeq,
    }
    const { trades } = matchOrder(record.orders, order, () => nanoid(8), this.blockedPair)
    record.trades.push(...trades)
    if (trades.length > 0) {
      // Counted from when trading starts on the screens: after an auction, once its result is gone.
      const start = Math.max(this.marketOpenedAt, this.auctionResultUntil ?? 0)
      const slot = Math.max(0, Math.floor((Date.now() - start) / PRICE_BAR_MS))
      for (const t of trades) addPrice(this.priceBars, record.year, slot, t.price)
    }

    // Only the fills just produced — O(fills), never a rescan of the tape, which reaches
    // thousands within a year. Catches both directions: the reserve's own marketable ask,
    // and a player's buy crossing a rung that was already resting.
    for (const t of trades) {
      if (t.sellerId === SCREENING_ID) {
        record.screeningReleased = round1((record.screeningReleased ?? 0) + t.qty)
        record.screeningRevenue = round1((record.screeningRevenue ?? 0) + t.qty * t.price)
        continue
      }
      if (t.sellerId !== RESERVE_ID) continue
      record.reserveReleased = round1(record.reserveReleased + t.qty)
      record.reserveRevenue = round1(record.reserveRevenue + t.qty * t.price)
    }
  }

  /**
   * Offer whatever rungs of the cost containment reserve the current price has unlocked.
   *
   * The trigger is the mean of this year's last few prints — not `bestBid` (one small bid
   * would unlock a rung) and not `lastPrice` (one outlier would, permanently, since the
   * ladder only ratchets one way).
   */
  private maybeReleaseReserve() {
    const cfg = this.state.config.allocation.reserve
    const record = this.currentYearRecord()
    if (!record) return
    // Nothing has printed this year, so there is no discovered price and no ceiling to
    // defend. Deliberately NOT falling back to last year's price: that would flood the
    // ladder before anyone had traded, and destroy the causal story — the price rose, and
    // THEN the regulator stepped in.
    const price = meanOfLast(record.trades, cfg.triggerTrades)
    if (price === null) return

    // The pot: the ladder and the repeating top-up. Inert in a year that opened with no
    // shortfall, as it always was, and when the host has switched the reserve off.
    if (cfg.enabled && record.reservePot > 0) {
      const base = round1(record.reservePot / cfg.steps[cfg.steps.length - 1].cumulativeFraction)
      for (const rung of plannedRelease(cfg, base, price, record.reserveCommitted)) {
        record.reserveCommitted = round1(record.reserveCommitted + rung.qty)
        this.submitOrder(RESERVE_ID, 'sell', rung.qty, rung.price)
      }
      // The repeating top-up, once per round. Flagged rather than folded into
      // `reserveCommitted`: that total is the ladder's own accumulator, and adding the top-up
      // to it would make the ladder believe it had already released more than it has.
      if (!record.reserveRecurringDone) {
        const extra = plannedRecurring(cfg, base, price)
        if (extra.length) {
          record.reserveRecurringDone = true
          for (const offer of extra) this.submitOrder(RESERVE_ID, 'sell', offer.qty, offer.price)
        }
      }
    }

    // Above the fine: the open-ended ladder, OUTSIDE the pot — offered whatever the pot is,
    // every round, one rung per `step` the price has reached (`reserve.openLadder`). The
    // issuance is summed only when a new rung is due: this runs on every order placed.
    //
    // NOT behind `cfg.enabled` (2026-11-16): the host's reserve switch stops the pot only.
    // Measured with the 20 shipped agents, a switched-off ladder let the price run to 2–4×
    // the fine and 14% of games ended with leaderboard points above 1,000 (CLAUDE.md §5,
    // precaution notes). Only the config (`openLadder.fraction` 0) turns it off.
    const ladder = cfg.openLadder
    if (ladder.fraction > 0 && price >= ladder.fromPrice + record.reserveLadderRungs * ladder.step) {
      const issuance = round1(
        record.regulatorPool + Object.values(record.freeAllocation).reduce((a, b) => a + b, 0),
      )
      for (const rung of plannedOpenLadder(cfg, issuance, price, record.reserveLadderRungs)) {
        record.reserveLadderRungs += 1
        this.submitOrder(RESERVE_ID, 'sell', rung.qty, rung.price)
      }
    }
  }

  /**
   * Two market makers may not trade with each other.
   *
   * Makers quote a narrow band around the same reference price, so with more than one of
   * them they cross constantly — and those prints are not liquidity, they are inventory
   * shuffling between makers at prices that then become the reference every maker quotes
   * from. The class sees volume and a moving price while none of it served an emitter.
   */
  private readonly blockedPair = (a: string, b: string): boolean => {
    const isMaker = (id: string) => this.getPlayer(id)?.botType === 'marketMaker'
    return isMaker(a) && isMaker(b)
  }

  cancelOrder(playerId: string, orderId: string) {
    this.requirePhase('trade')
    const record = this.currentYearRecord()!
    if (!cancelOrder(record.orders, playerId, orderId)) {
      throw new GameError('NO_ORDER', 'Order not found or already closed.')
    }
  }

  /**
   * Trade stage: buy permanent abatement capacity, raising installed capacity to
   * `fraction` of the company's un-abated emissions.
   *
   * Three things a caller must understand:
   *
   *  - **It costs money now and cuts nothing now.** The charge lands this year; the
   *    capacity comes online at the next `openYear`. Investing in the final year is simply
   *    wasted, which is why the client carries an unconditional warning.
   *  - **It only ever goes up.** A request below what is already committed is rejected
   *    rather than clamped: clamping would look like a successful un-install, charge
   *    nothing, and leave the client showing a level the company had already paid for.
   *  - **Every step pays the fee again.** Going 0 → 20% → 50% costs one more retrofit fee
   *    than going straight to 50%.
   *
   * Idempotent when the level is unchanged, and that is not a nicety: the compliance bot
   * calls this on every tick, so without the short-circuit a single bot would pay a dozen
   * fees a year.
   */
  setAbatement(playerId: string, fraction: number) {
    this.requirePhase('trade')
    if (!Number.isFinite(fraction) || fraction < 0) {
      throw new GameError('BAD_ABATE', 'Abatement fraction must be a non-negative number.')
    }
    const player = this.getPlayer(playerId)
    if (!player) throw new GameError('NO_PLAYER', 'Player not found.')
    const spec = forSector(this.state.config.abatement.sectors, player.industry)
    if (!spec) throw new GameError('NO_ABATEMENT', 'This company has no abatement option (market maker or noise bot).')
    const record = this.currentYearRecord()!
    // Two decimals, not one. `round1` here meant the stored fraction snapped to 10% steps,
    // which was survivable when the range was 0-100% but leaves only three usable choices
    // once the ceiling is 20% — and it silently contradicted the client's 1% slider.
    const target = Math.round(Math.min(this.roundAbatementCeiling(playerId, record.year), fraction) * 100) / 100
    const from = player.abatementCommitted
    if (target === from) return
    if (target < from) {
      throw new GameError(
        'ABATE_DOWN',
        `You have already installed ${Math.round(from * 100)}% of abatement capacity. Retrofits are permanent — you can add more, but not take it back.`,
      )
    }
    const cfg = this.state.config.abatement
    const spend = round1(
      installCost(
        this.unabatedFor(player, record.year),
        from,
        target,
        spec,
        cfg.fixedCostPerTonneBaseline * this.baselineFor(player),
      ) * this.installCostFactor(record.year),
    )
    player.abatementCommitted = target
    record.abatementInstalled[playerId] = target
    record.abatementSpend[playerId] = round1((record.abatementSpend[playerId] ?? 0) + spend)
  }

  /** The most of its un-abated emissions any company here may ever cut, across the game. */
  get abatementLifetimeCap(): number {
    return Math.max(0, Math.min(1, this.state.config.abatement.lifetimeCap))
  }

  /** The baseline-year emission the retrofit fee is scaled by. Fixed for the whole game. */
  baselineFor(player: Player): number {
    return player.emissions[this.state.config.emissions.baselineYear] ?? 0
  }

  /**
   * The mean this year's emissions are actually drawn around — last year's realized, with
   * whatever capacity came online this morning applied to it.
   *
   * Differs from `expectedEmission` in exactly one case: the year a new install switches
   * on. That is the year every "how many credits do I need?" calculation would otherwise
   * be wrong, in the same direction, for everyone who invested.
   */
  plannedEmission(playerId: string): number {
    const player = this.getPlayer(playerId)
    if (!player) return 0
    return this.plannedFor(player, this.state.currentYear ?? this.state.config.emissions.firstGameYear)
  }

  plannedFor(player: Player, year: number): number {
    const expected = expectedEmission(player, year)
    // The year's own stamp wherever there is one, so a settled round reports the level it was
    // actually drawn at however the crisis window has moved since. The live computation is
    // the fallback for a year that has not opened yet — including the call `openYear` itself
    // makes while sizing the reserve, before the record it is building has been stored.
    const stamped = this.state.years[year]
    const factor =
      (stamped?.emissionFactor ?? this.emissionFactorFor(year)) *
      (stamped ? (forSector(stamped.sectorEmissionFactor ?? {}, player.industry) ?? 1) : this.sectorFactorFor(year, player.industry))
    return round1(
      expected *
        (1 - incrementalFraction(player.abatementInForce, player.abatementEmbedded)) *
        factor,
    )
  }

  /**
   * Emissions stripped of the cuts already in them — the base every fraction in this model
   * is a fraction of, and the base an install is sized and priced against.
   */
  unabatedEmission(playerId: string): number {
    const player = this.getPlayer(playerId)
    if (!player) return 0
    return this.unabatedFor(player, this.state.currentYear ?? this.state.config.emissions.firstGameYear)
  }

  unabatedFor(player: Player, year: number): number {
    return round1(unabatedFrom(this.plannedFor(player, year), player.abatementInForce))
  }

  /** The retrofit fee this company pays per install step. */
  abatementFixedCost(playerId: string): number {
    const player = this.getPlayer(playerId)
    if (!player) return 0
    return round1(this.state.config.abatement.fixedCostPerTonneBaseline * this.baselineFor(player))
  }

  getPlayer(playerId: string): Player | undefined {
    return this.state.players.find((p) => p.id === playerId)
  }
}

export class SessionStore {
  private byCode = new Map<string, Session>()

  create(capMode: CapMode, seed?: number, override?: DeepPartial<GameConfig>): Session {
    const session = new Session(capMode, seed, override)
    this.byCode.set(session.state.roomCode, session)
    return session
  }

  get(roomCode: string): Session | undefined {
    return this.byCode.get(roomCode.toUpperCase())
  }

  /**
   * Rooms worth ticking. Finished games and rooms with no bots are skipped — the driver
   * used to walk every session ever created, forever.
   */
  activeSessions(): Session[] {
    const out: Session[] = []
    for (const session of this.byCode.values()) {
      if (session.state.phase === 'ended') continue
      if (!session.state.players.some((p) => p.isBot)) continue
      out.push(session)
    }
    return out
  }

  /**
   * Drops finished and abandoned rooms, returning the codes removed so the caller can
   * discard whatever it keyed by them. Nothing ever removed a session before this, so a
   * long-lived server leaked one full Session — every year's orders and trades — per class.
   */
  sweep(now = Date.now()): string[] {
    const dropped: string[] = []
    for (const [code, session] of this.byCode) {
      const { endedGraceMs, idleTtlMs } = session.state.config.session
      const finished = session.endedAt !== null && now - session.endedAt > endedGraceMs
      const abandoned =
        // An RL agent never disconnects, so it cannot be what keeps an abandoned room alive.
        !session.state.players.some((p) => p.connected && !p.isBot && !p.agentModel) &&
        now - session.lastActivity > idleTtlMs
      if (finished || abandoned) {
        this.byCode.delete(code)
        dropped.push(code)
      }
    }
    return dropped
  }

  findByHostToken(token: string): Session | undefined {
    for (const session of this.byCode.values()) {
      if (session.hostToken === token) return session
    }
    return undefined
  }

  findByPlayerToken(token: string): { session: Session; playerId: string } | undefined {
    for (const session of this.byCode.values()) {
      const playerId = session.playerTokens.get(token)
      if (playerId) return { session, playerId }
    }
    return undefined
  }
}
