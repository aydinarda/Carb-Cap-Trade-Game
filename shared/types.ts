import type { GameConfig } from './config/schema'
import type { Industry, Sector } from './constants'
import type { AbatementSpec } from './engine/abatementModels'
import type { AuctionBid } from './engine/auction'
import type { ScreeningColor, StockBook, StockConfiscation } from './engine/screening'

export type { ScreeningColor } from './engine/screening'

export type CapMode = 'grandfathering' | 'benchmarking' | 'auctioning' | 'hybrid'

/** Backend bot archetypes (auctioning mode). See server/bots/. */
export type BotType = 'compliance' | 'planner' | 'marketMaker' | 'speculator' | 'noise'

export type Phase =
  | 'lobby' // registration open, players joining and picking industries
  | 'cap' // players request extra credits from the regulator pool
  | 'reveal' // realized emissions shown
  | 'trade' // student order-book market is open
  | 'yearSummary' // year settled: penalties applied, results shown
  | 'ended'

export interface PlayerProfile {
  industry: Sector
  /** Absolute year -> tCO2. Years 1..10 are generated history; 11+ are realized. */
  emissions: Record<number, number>
}

export interface Player extends PlayerProfile {
  id: string // "P1", "P2", … in join order (matches the notebook)
  name: string
  connected: boolean
  /** Cumulative actual cost across years (abatement + credit spend + penalties). */
  score: number
  /** Cumulative best-achievable cost — the per-company optimum benchmark. */
  optimalScore: number
  /**
   * Cumulative euros of value left on the table by the yearly investment decision, measured
   * against the payback rule at the price that was on screen when the decision was taken.
   * See `investmentGap`. Never decreases — beating the rule scores 0, not a credit.
   */
  investmentGapTotal: number
  /**
   * The same ledger as `score`, but with the penalty charged against the emission the
   * company PLANNED for rather than the one the dice produced.
   *
   * `score` is the money — it always uses the realized emission, because that is what was
   * actually owed. This is the version the leaderboard scores, and it exists because the
   * benchmark it is compared against never pays a fine: the optimum covers `plannedEmission`
   * exactly, while a real player has to commit before the draw. Measured over 45 companies
   * running byte-identical strategy code, that asymmetry alone spread the leaderboard from
   * 10 to 100 points, with the cover error explaining r = −0.74 of it. Charging both sides
   * against the same number cancels the draw instead of scoring it.
   */
  decisionScore: number
  /**
   * EU-ETS carry balance rolled between years: positive = allowances banked from a
   * surplus year; negative = a make-good debt from an uncovered year. Added to the
   * next year's holdings; monetized at the final market price when the game ends.
   */
  bankedCredits: number
  /**
   * Installed abatement capacity, as a fraction of the company's **un-abated** emissions.
   * Three numbers because the capacity is permanent and takes a year to come online:
   *
   *  - `abatementCommitted` — everything paid for. Monotonically rising, capped by
   *    `config.abatement.lifetimeCap`. Effective from NEXT year.
   *  - `abatementInForce`   — what is cutting THIS year's emissions. Only `openYear` moves
   *    it, which is precisely what makes the one-year lag impossible to bypass.
   *  - `abatementEmbedded`  — the level already baked into the last realized emission, and
   *    so the divisor that recovers the un-abated level from it.
   *
   * Invariant: 0 ≤ embedded ≤ inForce ≤ committed ≤ lifetimeCap.
   */
  abatementInForce: number
  abatementCommitted: number
  abatementEmbedded: number
  /** Backend bot (no socket). Undefined for human players. */
  isBot?: boolean
  /** Which archetype this bot plays (only set when isBot). */
  botType?: BotType
  /**
   * The trained RL model playing this company, when the host added it as an agent (server/rl/).
   * Not a bot: it joins and plays as a student, which is what it was trained as.
   */
  agentModel?: string
}

export type OrderSide = 'buy' | 'sell'

export interface Order {
  id: string
  playerId: string
  side: OrderSide
  qty: number
  remaining: number
  price: number
  status: 'open' | 'filled' | 'cancelled'
  seq: number // placement order, for time priority
}

/** One of a company's own orders, as its trade screen lists it. */
export type MyOrder = Omit<Order, 'playerId'>

export interface Trade {
  id: string
  buyerId: string
  sellerId: string
  qty: number
  price: number
  seq: number
}

/**
 * One bar (candle) of the price chart: the round, which stretch of the open market it covers
 * (`barMs` each, counted from the opening), and the first, highest, lowest and last price.
 * An array rather than an object because all of them go out with every snapshot.
 */
export type PriceBar = [year: number, slot: number, open: number, high: number, low: number, close: number]

/** The price chart: its bars, oldest first, and how much trading one of them covers. */
export interface PriceChartView {
  barMs: number
  bars: PriceBar[]
}

/** Live order-book market view (shared by players and host). */
export interface MarketView {
  bids: Order[] // open buys, best (highest price) first
  asks: Order[] // open sells, best (lowest price) first
  trades: Trade[] // most recent first
  lastPrice: number | null
  bestBid: number | null
  bestAsk: number | null
  vwap: number | null
  volume: number
}

export interface PlayerSettlement {
  shortage: number
  /** Cost of the emission cuts the company invested in this year. */
  abatementCost: number
  /** Cap-stage cost (auction) + cash spent buying in the market. */
  purchaseCost: number
  /** Cash earned selling in the market. */
  sellIncome: number
  /** shortage × penaltyRate, on the part fined THIS year (not borrowed, nothing pending). */
  penaltyCost: number
  /**
   * Last year's shortfall that this year's share could not cover, fined when this year opened
   * (`Session.resolveBorrowing`). 0 when there was none.
   */
  carriedPenaltyCost: number
  /** abatementCost + purchaseCost − sellIncome + penaltyCost + carriedPenaltyCost. */
  yearCost: number
}

/** A shortfall waiting for next year's share, with what resolving it needs from the year it was in. */
export interface BorrowPending {
  /** Realized − held, tonnes. */
  short: number
  /** Planned − held: what the leaderboard ledger scores (the dice removed). */
  plannedShort: number
  /** The year's planned emission — the base of a voted borrowing cap. */
  planned: number
  /** The year's price, at which the ledger already valued the shortfall as borrowed. */
  refPrice: number
  /** The penalty rate in force that year. */
  penaltyRate: number
}

export interface YearRecord {
  year: number
  freeAllocation: Record<string, number>
  /** Credits acquired at the cap stage: auction award (auctioning) or 0 (G/B). */
  regulatorGranted: Record<string, number>
  /** Auctioning mode: the auction supply (= the cap). Unused for G/B. */
  regulatorPool: number
  /** EU-ETS carry banked (+) or owed (−) coming INTO this year, per company. */
  carriedIn: Record<string, number>
  realized: Record<string, number>
  /**
   * The multiplier this year's emissions were drawn around, relative to last year's realized
   * level. 1 in an ordinary year; above 1 in the round an energy crisis opens; below 1 in the
   * round it lifts. See `Session.emissionFactorFor`.
   *
   * **Stamped at year open, not derived on read**, and that is the point rather than a
   * nicety. `plannedFor` is asked about a year by the scorer, the host history view and the
   * simulator long after it settled, and the instructor can withdraw or shorten a crisis at
   * any time. A closed year that recomputed its factor from the live window would answer a
   * different number than the one its emissions were actually drawn around, and the scoring
   * benchmark for a round the class has already been charged for would move under it.
   *
   * Re-stamped only while the round's emissions are still undrawn — which is exactly what
   * makes "the crisis starts now" honest without letting it rewrite history.
   */
  emissionFactor: number
  /**
   * The nuclear closure's share of that multiplier, by sector: `1 + m` for a sector in the round
   * the closure lands, 1 otherwise. Stamped with `emissionFactor` and for the same reason; absent
   * in a game without a closure. See `Session.sectorFactorFor`.
   */
  sectorEmissionFactor?: Partial<Record<Industry, number>>
  /** Continuous order-book market: resting/filled orders and executed trades. */
  orders: Order[]
  trades: Trade[]
  /**
   * Installed capacity **in force this year** (0..1) — the cut actually applied to this
   * year's realized emissions. Populated from `Player.abatementInForce` at year open, and
   * no longer wiped: capacity is permanent, so it carries across years.
   */
  abatement: Record<string, number>
  /** Capacity newly committed during this year. Comes online next year. */
  abatementInstalled: Record<string, number>
  /** Money charged for those installs — fee(s) plus the variable cost of the new slice. */
  abatementSpend: Record<string, number>
  /**
   * Borrowing (when enabled): companies that turned the option OFF this year. The option starts
   * out selected every year, so an absent id is opted in.
   */
  borrowOptOut?: Record<string, true>
  /**
   * Borrowing (when enabled): tonnes of this year's shortfall covered from next year's share,
   * unfined. Decided when next year OPENS — the share is only known then — so filled in at that
   * moment (`Session.resolveBorrowing`), or at the end of the game, when there is no next share.
   */
  borrowed?: Record<string, number>
  /** Of this year's shortfall, the tonnes next year's share could not cover — fined when it opened. */
  borrowFined?: Record<string, number>
  /**
   * The shortfalls waiting for next year's share: the companies that kept borrowing selected and
   * ended the year short. Removed once resolved.
   */
  borrowPending?: Record<string, BorrowPending>
  /** This year's fines for LAST year's unborrowed shortfall, charged when this year opened (€). */
  carriedPenalty?: Record<string, number>
  /** The leaderboard ledger's share of those: (fine − last year's price) × the planned unborrowed tonnes. */
  carriedDecision?: Record<string, number>
  /** Screening: credits the instructor took back from a company this year. */
  confiscated?: Record<string, number>
  /** Screening: the same, one entry per penalty, placed among the year's trades for the stock ledger. */
  confiscations?: StockConfiscation[]
  /** Screening: of those, sold back into the market, and what they fetched. */
  screeningReleased?: number
  screeningRevenue?: number
  /** Auctioning mode: each company's sealed bid at the cap stage (one step, or a sweep). */
  auctionBid: Record<string, AuctionBid>
  /** Auctioning mode: uniform clearing price after the auction closes. */
  auctionPrice: number | null
  /**
   * Unit price charged for everything in `regulatorGranted`: the auction clearing
   * price under auctioning, the opening reference price for the trader-bot seed
   * under benchmarking, 0 under grandfathering.
   */
  primaryPrice: number | null
  settlement: Record<string, PlayerSettlement> | null
  /**
   * The benchmark this year's ledger is scored against, per company — what `optimalYearCost`
   * says the same position would have cost played perfectly.
   *
   * Stored rather than recomputed because it depends on the year's discovered price, which
   * is only knowable at settlement, and because "my costs look fine, why is my score low?"
   * is unanswerable without putting the two numbers side by side for the round in question.
   */
  optimalCost: Record<string, number>
  /** Value left on the table by this year's investment decision — see `investmentGap`. */
  investmentGap: Record<string, number>
  /** The ledger with the penalty taken against `planned` — see `Player.decisionScore`. */
  decisionCost: Record<string, number>
  netPosition: Record<string, number>
  /**
   * Cost containment reserve. Fixed at year open; 0 means inert for this year — which is the
   * correct state whenever issuance already meets need (auctioning at auctionCapRatio >= 1).
   */
  reservePot: number
  /** Credits the reserve has actually SOLD this year. */
  reserveReleased: number
  /**
   * Sold PLUS still resting unsold. This is what the ladder measures itself against, and it
   * is tracked incrementally rather than derived: scanning open orders on every placeOrder
   * would be O(orders) per order, and `orders` reaches thousands in a full year.
   */
  reserveCommitted: number
  /** Cash the reserve collected. Belongs to nobody — never enters a player's ledger. */
  reserveRevenue: number
  /**
   * Whether this round's repeating top-up has already been offered.
   *
   * The ladder is idempotent through `reserveCommitted`, but the recurring offer must fire
   * exactly ONCE per round no matter how many times the price is re-checked — the release is
   * evaluated on every order placed.
   */
  reserveRecurringDone: boolean
  /**
   * How many rungs of the open-ended ladder above the fine (`reserve.openLadder`) this round
   * has offered. Each rung is offered once a round; a new round starts again at 0.
   */
  reserveLadderRungs: number
}

/**
 * Flat, read-only projection of `GameConfig` for the host UI — exactly what the settings
 * panel renders, and nothing more.
 *
 * The full config is deliberately NOT sent: `hostSnapshot()` is rebuilt and pushed to
 * every connected socket on every bot tick, so shipping the ~60 nested fields the UI
 * never reads would be a real hot-path cost. Derived in `views.ts`, never stored.
 */
export interface HostConfigView {
  /** Cost per tCO2 of emissions left uncovered at settlement. */
  penaltyRate: number
  /** Companies may cover a shortfall from next year's share, unfined. */
  borrowingEnabled: boolean
  /** Most a company may borrow, as a fraction of next year's share; null = no limit. */
  borrowLimitFrac: number | null
  /** The market-cornering screen runs at every round's close. */
  screeningEnabled: boolean
  /** Year-1 reference price as a fraction of the penalty, before anything has traded. */
  openingReferenceFraction: number
  /** Grandfathering free credits = this × Σbaseline. */
  freeCreditRatio: number
  /** Whether the yearly reduction factor tightens grandfathering too. */
  applyLRFToGrandfathering: boolean
  /** Market-maker target inventory, as a share of everything in circulation. */
  marketMakerInvFrac: number
  /**
   * Whether the agents' self-imposed price ceiling includes the make-good carry.
   *
   * Sent so an external harness can FOLLOW the ceiling the bots actually use rather than
   * mirroring it from a comment. The fine is not economically a ceiling — an uncovered tonne
   * is fined AND still owed — but every bot clamps at `penaltyRate` while this is off, and a
   * harness valuing tonnes higher would outbid all of them.
   */
  ceilingIncludesCarry: boolean
  /** Auctioning supply = auctionCapRatio × Σbaseline (host-tunable, ≤ 1 = scarcer). */
  auctionCapRatio: number
  /** Auction supply and benchmark shrink by this factor each year (EU-ETS LRF); 1 = flat. */
  capReductionFactor: number
  /** Benchmarking mode: free credits per company, by industry. */
  benchmark: Record<Industry, number>
  /** Hybrid mode: share of the sector benchmark issued free, by industry (0 = none). */
  hybridFreeShare: Record<Industry, number>
  /** Sector averages the benchmark is set against, so the panel's "% below" hint follows
   *  a scenario that changed the emission ranges. */
  sectorAverage: Record<Industry, number>
  /** Read-only display of the active MAC curve per sector. */
  abatement: Record<Industry, AbatementSpec>
  /** Most of its un-abated emissions a company may cut across the WHOLE game. */
  abatementLifetimeCap: number
  /** Retrofit fee per install step, × the company's baseline emission. */
  abatementFixedCost: number
  /** Green subsidy: how far ahead an announcement lands, and how deep the discount is. */
  subsidyLeadRounds: number
  subsidyDiscount: number
  /** Technology breakthrough: the ceiling it raises the budget to, and its lead time. */
  techLifetimeCap: number
  techLeadRounds: number
  /** Energy crisis: how far above trend it pushes emissions while it runs. */
  energyCrisisMagnitude: number
  /** Rate cut: its length and both arms. Host-only — the class is told none of these. */
  rateCutRounds: number
  rateCutInvestmentDiscount: number
  rateCutDemandIncrease: number
  /** Nuclear closure: the class-wide step, the sectors with their own, and its lead time. */
  nuclearMagnitude: number
  nuclearSectorMagnitude: Partial<Record<Industry, number>>
  nuclearLeadRounds: number
  /** Hybrid free allocation cut: the factor on every free share, and its lead time. */
  freeCutFactor: number
  freeCutLeadRounds: number
  /** Borrowing referendum: the cap it proposes (× planned emission) and its two clocks. */
  referendumBorrowLimitFrac: number
  referendumChatSeconds: number
  referendumVoteSeconds: number
  /** Cost containment reserve: whether it is armed, and the ladder it would release on. */
  reserveEnabled: boolean
  reserveSteps: { triggerPrice: number; cumulativeFraction: number }[]
}

/**
 * A green subsidy the instructor has announced: a window of rounds in which installing
 * abatement capacity is cheaper.
 *
 * Announced ahead of time and visible to every player from the moment it is declared, so a
 * company can hold off on a retrofit it was about to buy. `announcedIn` is kept for the
 * host's own record of when the decision was taken.
 */
export interface SubsidyWindow {
  /** Round the announcement was made in. */
  announcedIn: number
  /** First round the discount applies to. */
  fromYear: number
  /** Last round it applies to, inclusive. */
  toYear: number
  /** Share off the install cost, e.g. 0.25. */
  discount: number
}

/**
 * A technology breakthrough: a higher lifetime abatement budget for some or all companies.
 *
 * Modelled per COMPANY from the outset even though the only trigger today is a class-wide
 * announcement by the instructor. The intended next step is letting a company earn the
 * unlock itself — research it, or buy it — and if the ceiling were a single global number
 * that would be a new mechanic rather than a new trigger. `scope: null` is the class-wide
 * case; a list of ids is an unlock those companies hold and nobody else does.
 *
 * Unlocks COMPOSE BY MAXIMUM, never by addition: two breakthroughs do not let a company cut
 * 140% of its emissions.
 */
export interface TechUnlock {
  id: string
  /** Human-readable, shown to the class — "Carbon capture retrofit", etc. */
  label: string
  /** Round the announcement was made in. */
  announcedIn: number
  /** First round the higher ceiling applies. */
  fromYear: number
  /** The ceiling the lifetime abatement budget is raised TO (0..1). */
  lifetimeCap: number
  /** Companies it applies to; null means the whole class. */
  scope: string[] | null
}

/**
 * An energy crisis the instructor has declared: a window in which every company emits more.
 *
 * The counterpart to `SubsidyWindow`, and deliberately its opposite in both directions. A
 * subsidy is announced ahead of the round it applies to, because its lesson is the option
 * value of waiting. A crisis lands in the round it is declared in, because its lesson is
 * what a scheme does when demand moves under it and nobody had time to position — the class
 * discovers it by watching its own gap open, which is how the 2021-22 gas shock reached
 * every compliance desk in Europe.
 *
 * It is symmetric by construction: the same `magnitude` for every company, whatever sector
 * it drew. That is what keeps it an event rather than a dice roll — it changes the landscape
 * without choosing a winner.
 *
 * `magnitude` is a STEP, not a compounding rate. Emissions rise by it once when the window
 * opens, hold while it runs, and fall back by the same factor the round after it closes. See
 * `Session.emissionFactorFor`.
 */
export interface EnergyCrisis {
  /** Round the crisis was declared in. */
  announcedIn: number
  /** First round emissions are raised — the round it was declared in, or the next one. */
  fromYear: number
  /** Last round it applies to, inclusive. Emissions step back down the round after. */
  toYear: number
  /** Share emissions are raised by while it runs, e.g. 0.1. */
  magnitude: number
}

/**
 * A cut in global interest rates the instructor has triggered: cheap credit, for a fixed
 * window, pulling the game in two directions at once.
 *
 *  - **investmentDiscount** — capital is cheaper, so installing abatement capacity costs less.
 *  - **demandIncrease** — cheap credit means more output, so expected emissions rise.
 *
 * **The class is never told either number.** This is the one event whose mechanics stay with
 * the host: players get the headline (`RateCutNotice`) and nothing else, so what reaches them
 * is a cheaper retrofit quote and a higher emission forecast with no stated connection
 * between the two. Working out that both came from the same announcement — and that they
 * point at opposite responses — is the exercise.
 *
 * That is why it does not violate the "no dice" principle the other events are built on: it
 * is symmetric across the whole class and it changes no company's score directly. What it
 * withholds is the explanation, not the information — every number a player needs to decide
 * with is on their own screen, correctly priced.
 */
export interface RateCut {
  /** Round the cut was triggered in. */
  announcedIn: number
  /** First round it applies to — the round it was triggered in, or the next one. */
  fromYear: number
  /** Last round it applies to, inclusive. */
  toYear: number
  /** Share off the cost of installing abatement capacity, e.g. 0.07. HOST ONLY. */
  investmentDiscount: number
  /** Share expected emissions rise by while it runs, e.g. 0.08. HOST ONLY. */
  demandIncrease: number
}

/**
 * What the CLASS is told about a rate cut: that it happened and when, and nothing else.
 *
 * The magnitudes are omitted at the type level rather than by remembering not to send them,
 * so a future field added to `RateCut` is withheld by default instead of leaking the first
 * time someone spreads the object into a player snapshot.
 */
export type RateCutNotice = Omit<RateCut, 'investmentDiscount' | 'demandIncrease'>

/**
 * Nuclear plants are closing — see `emissions.nuclear` in the config. Every company emits
 * `magnitude` more from `fromYear` on, a sector in `sectorMagnitude` its own figure instead.
 * Permanent: one step up, never back down. Not covert: the class is told both numbers.
 */
export interface NuclearClosure {
  /** Round the closure was announced in. */
  announcedIn: number
  /** First round emissions are raised. */
  fromYear: number
  magnitude: number
  sectorMagnitude: Partial<Record<Industry, number>>
}

/**
 * Hybrid only: from `fromYear` on every sector's free share is multiplied by `factor`, for good.
 * The cap does not move, so the cut is sold at the auction instead — see `allocation.freeCut`.
 */
export interface FreeAllocationCut {
  announcedIn: number
  fromYear: number
  factor: number
}

export type VoteChoice = 'yes' | 'no'

/** One line of the referendum chat. `from` is a player id, or 'host' for the instructor. */
export interface ChatMessage {
  id: number
  from: string
  name: string
  text: string
  /** Server time, epoch ms. */
  at: number
}

/** What a referendum asks. One kind so far: cap borrowing at `frac` × planned emission. */
export interface ReferendumProposal {
  kind: 'borrowLimit'
  frac: number
}

export interface ReferendumResult {
  approved: boolean
  yes: number
  no: number
  /** Companies that could vote (emitters); the rest of them abstained. */
  eligible: number
}

/**
 * A referendum on a rule change, held in a year summary (`Session.openReferendum`): a chat stage,
 * then a vote stage, each on its own clock, then closed with its result. A simple majority of
 * the votes cast carries it; a tie keeps the rules as they are. One company, one vote; pure-trader
 * bots have no emissions and no vote.
 */
export interface Referendum {
  id: number
  /** The year summary it was held in. */
  year: number
  proposal: ReferendumProposal
  stage: 'chat' | 'vote' | 'closed'
  chatSeconds: number
  voteSeconds: number
  /** When the current stage ends, epoch ms; null once closed. */
  stageEndsAt: number | null
  chat: ChatMessage[]
  votes: Record<string, VoteChoice>
  result: ReferendumResult | null
  /** The first round the rule applies to if it passes. */
  appliesFrom: number
}

/** A borrowing cap the class voted in: at most `frac` × planned emission, from `fromYear` on. */
export interface BorrowLimitRule {
  frac: number
  fromYear: number
}

/** A referendum as a screen shows it. */
export interface ReferendumView {
  id: number
  year: number
  proposal: ReferendumProposal
  stage: Referendum['stage']
  chatSeconds: number
  voteSeconds: number
  /** Time left in the current stage when the snapshot was built; null once closed. */
  remainingMs: number | null
  chat: ChatMessage[]
  result: ReferendumResult | null
  appliesFrom: number
  /** Player screens: this company's vote, and whether it may vote at all. */
  myVote?: VoteChoice | null
  canVote?: boolean
  /** Host screen: the count while the vote is open. Players see the result only. */
  live?: { yes: number; no: number; eligible: number }
}

export interface GameState {
  roomCode: string
  seed: number
  capMode: CapMode | null
  phase: Phase
  currentYear: number
  players: Player[]
  years: Record<number, YearRecord>
  config: GameConfig
  /** Computed once when leaving the lobby; fixed across years (see OQ-2 in the plan). */
  freeCreditLimit: number | null
  /** The green subsidy in force or announced, if the instructor has declared one. */
  subsidy: SubsidyWindow | null
  /** Technology breakthroughs announced so far. Append-only within a game. */
  techUnlocks: TechUnlock[]
  /** The energy crisis running or declared, if the instructor has called one. */
  energyCrisis: EnergyCrisis | null
  /** The interest-rate cut running or triggered, if the instructor has called one. */
  rateCut: RateCut | null
  /** Nuclear plants closing, if the instructor has announced it. Permanent once it lands. */
  nuclearClosure: NuclearClosure | null
  /** Hybrid: the free allocation cut, if the instructor has announced it. Permanent. */
  freeAllocationCut: FreeAllocationCut | null
  /** The referendum running, or the last one held (kept, closed, so screens can show its result). */
  referendum: Referendum | null
  /** The borrowing cap the class voted in, if one passed. */
  borrowLimitRule: BorrowLimitRule | null
  /** Companies the market-cornering screen has listed, by player id. Listed once, listed for good. */
  screening: Record<string, ScreeningEntry>
  /**
   * The active screening's stock ledger (shared/engine/screening.ts `replayStockYear`), as it
   * stood when year `stockBooksYear` closed. The year in progress is replayed on top of it.
   */
  stockBooks: Record<string, StockBook>
  stockBooksYear: number | null
}

/** One company on the regulator's screening list. It stays listed for the rest of the game. */
export interface ScreeningEntry {
  /**
   * The last round (year) the one-round cornering screen (`screenRound`) flagged it in, and how
   * many rounds it has flagged it. Null when only the stock ledger's colours listed it. This is
   * what the company is told about and what bots react to (`holdRounds`), unchanged.
   */
  lastFlaggedYear: number | null
  flaggedRounds: number
  /** Why, from the last round the one-round screen flagged it in — what the company is shown. */
  reasons: string[]
  /** 'cleared' = the instructor judged it fine; a new flag or new extra profit reopens it. */
  status: 'watch' | 'penalized' | 'cleared'
  /**
   * Every penalty: credits taken back and the price they were offered back at (0 t outside the
   * trade window), the extra profit returned and the total charged (profit × (1 + fineMultiple)).
   */
  penalties: { year: number; qty: number; price: number; profit?: number; charged?: number }[]
  /** The round it was first listed in. */
  listedYear: number
  /** Round by round, the colour and every reason it was listed for, and the host's actions. Kept for the game. */
  log: { year: number; color: ScreeningColor; reasons: string[] }[]
  /** Extra profit already charged back (€), and waived by Clear (€). What is still open = realised − both. */
  collected: number
  cleared: number
}

/** What a company sees about its own screening. */
export interface ScreeningNotice {
  reasons: string[]
  /** Tonnes the instructor has taken back from it so far, if any. */
  penalized: number
  /** A penalty takes back what it holds above this × its planned emission. */
  keepMultiple: number
  /** Euros charged so far: extra profit returned plus the fine on it. */
  charged: number
}

/**
 * What a company's own screen says about the instructor's screening list: that it is under
 * investigation, the numbers behind it, and every penalty it got. Unlike `ScreeningNotice`, which
 * follows the one-round screen only, this follows what the instructor sees and acts on.
 */
export interface InvestigationNotice {
  /** Its colour on the instructor's list now; null when it is not under investigation. */
  level: 'yellow' | 'red' | null
  /** Credits held, and planned emission, this year. */
  held: number
  need: number
  /** More than this × need counts as stockpiling, and a penalty takes back what is above it… */
  limit: number
  /** …which is this many tonnes now (0 once the year is settled). */
  over: number
  /** Credits it bought above the limit are part of why it is under investigation. */
  stockpiling: boolean
  /** Extra profit made reselling such credits, still open to a charge, and that charge (€). */
  profit: number
  charge: number
  /** A penalty takes the extra profit back, plus this many times it. */
  fineMultiple: number
  /** The one-round cornering screen's reasons, while they are fresh. */
  reasons: string[]
  /** Penalties so far, and what they took back (t) and charged (€) in total. */
  penalties: number
  takenTotal: number
  chargedTotal: number
  /** The last penalty, in the round it was given and the next (`screening.holdRounds`). */
  latest: { qty: number; price: number; profit: number; charged: number } | null
}

/** One company in the instructor's screening table: every emitter, listed or not. */
export interface ScreeningRow {
  id: string
  name: string
  kind: string
  /** The colour band now: none = no issue, yellow = watch, red = should be penalised. */
  color: ScreeningColor
  /** On the screening list (stays for the game once on it). */
  listed: boolean
  status: ScreeningEntry['status'] | null
  /** Whether the company is shown "under screening" (flagged within `screening.holdRounds`, not cleared). */
  active: boolean
  lastFlaggedYear: number | null
  flaggedRounds: number
  listedYear: number | null
  /** The one-round screen's reasons and the stock ledger's, now. */
  reasons: string[]
  planned: number
  held: number
  /** Stock bought above keepMultiple × planned emission, and that ÷ planned emission. */
  excess: number
  excessRatio: number
  /** Average cost of that stock (€/t); null with none. */
  avgCost: number | null
  /** Extra profit realised and not yet charged or waived (€), and that per tonne of baseline. */
  openProfit: number
  profitPerTonne: number
  /** What Penalize collects now: openProfit × (1 + fineMultiple). */
  charge: number
  /** What a penalty would take back now: holdings above keepMultiple × planned (trade window only). */
  takeable: number
  /** Tonnes taken back and euros charged so far. */
  penalized: number
  charged: number
  /** The latest log lines, newest first. */
  log: ScreeningEntry['log']
}

// ---- Role-scoped views sent over the wire ----

export interface PublicPlayerInfo {
  id: string
  name: string
  industry: Sector
  connected: boolean
  isBot?: boolean
  botType?: BotType
}

/** A company's borrowing this year, as its screen shows it. */
export interface BorrowView {
  /** What the room is measured against: next year's auction share, or next year's free allocation. */
  basis: 'auction' | 'free'
  /** Whether the option is selected this year (it starts out selected). */
  optIn: boolean
  /**
   * Most it may borrow for this year's shortfall, in tonnes, as next year's share looks NOW; null =
   * no limit, or already decided. An estimate: the share is only known when next year opens.
   */
  room: number | null
  /** This year's shortfall waiting for next year's share (after settlement, until next year opens). */
  pending: number | null
  /** Tonnes of this year's shortfall borrowed, once next year opened; null until then. */
  borrowed: number | null
  /** How LAST year's shortfall came out when this year opened: borrowed, fined (t) and the fine (€). */
  lastYear: { borrowed: number; fined: number; fine: number } | null
}

/** What a player knows about themself in the current year. */
export interface YouView {
  id: string
  name: string
  industry: Sector
  emissions: Record<number, number>
  score: number
  freeAllocation: number | null
  /** Auctioning mode: this company's submitted bid (one step, or a sweep in `steps`). */
  auctionBid: AuctionBid | null
  /** Borrowing from next year's share — null when the session has it switched off. */
  borrow: BorrowView | null
  /**
   * Set while the one-round cornering screen has this company flagged. RL agents observe it and
   * were trained on exactly this signal; what the player is shown is `investigation`.
   */
  screening: ScreeningNotice | null
  /** What the player is told: under investigation (yellow or red on the instructor's list), or penalized. */
  investigation: InvestigationNotice | null
  /** Auctioning mode: credits won at the auction. */
  auctionAward: number | null
  /** This company's executed trades, newest first. */
  myTrades: Trade[]
  /**
   * This company's orders this round, newest first: every open one, and the last few filled or
   * cancelled ones. Only while the market is open; empty otherwise.
   *
   * Not a copy of `market.bids`/`market.asks`: those carry the best 25 of each side, so an order
   * with 25 better ones in front of it is still open but appears in neither.
   */
  myOrders: MyOrder[]
  /** Installed capacity cutting THIS year's emissions (0..1). */
  abatementInForce: number | null
  /** Everything paid for. Above `abatementInForce` until next year opens. */
  abatementCommitted: number
  /** Un-abated emissions — the base every fraction on this screen is a fraction of. */
  unabatedExpected: number
  /**
   * The retrofit fee this company pays per install step, in euros. Sent as a number rather
   * than as the rule that produces it (`fee × baseline`) so the client cannot compute a
   * different figure from the one it will actually be charged.
   */
  abatementFixedCost: number
  /** EU-ETS carry into this year: banked allowances (+) or make-good debt (−). */
  banked: number | null
  /** free + regulatorGranted + banked + net traded, this year. */
  creditsHeld: number | null
  /**
   * The mean this year's emissions are drawn around — capacity already in force applied.
   * This is what the company must actually cover, and it does NOT move when the slider
   * moves: a retrofit bought today changes next year's number, never this one.
   */
  plannedEmission: number
  /** Last year's realized, before this year's capacity. Kept for the history chart. */
  expectedEmission: number | null
  /** Actual emission — revealed only at year end (settlement). */
  realized: number | null
  netPosition: number | null
  settlement: PlayerSettlement | null
}

export interface LeaderboardRow {
  id: string
  name: string
  industry: Sector
  /** Raw cumulative cost. */
  score: number
  /**
   * 0–100, **higher is better**, and the column the table is ranked on.
   *
   * `100 × exp(−gap / pointsScale)` where `gap = tradingGap + investmentWeight ×
   * investmentGap`. 100 is play with nothing left on the table; the scale is exponential so
   * the ranking never has to be re-based on whatever the worst round of the day happened to
   * be. Pure-trader bots have no baseline to normalize against and no emissions to abate,
   * so they get `null` here and sort after the emitters on raw P&L.
   */
  points: number | null
  /** Euros of excess cover cost per tonne of baseline — the trading half of the gap. */
  tradingGap: number
  /** Euros of forgone retrofit value per tonne of baseline — the investment half. */
  investmentGap: number
  /**
   * Emitters: the combined gap, lowest is best — the quantity `points` is derived from,
   * kept so the host can see the raw number behind the grade.
   * Pure-trader bots: raw cumulative P&L.
   */
  normalizedScore: number
  isBot?: boolean
  botType?: BotType
}

export interface PlayerSnapshot {
  role: 'player'
  roomCode: string
  capMode: CapMode | null
  phase: Phase
  currentYear: number
  playerCount: number
  roster: PublicPlayerInfo[]
  /** This player's sector MAC curve, for the live abatement-cost preview. The client
   *  evaluates it with the same shared functions the server settles with. Null for a market
   *  maker, which has no production to abate (only the host's watch view ever shows one). */
  abatement: AbatementSpec | null
  /** Most of its un-abated emissions this company may EVER cut — the slider's ceiling, and
   *  a lifetime budget rather than a per-year limit. The server clamps to the same number,
   *  so this is a UI affordance, not the enforcement. */
  abatementLifetimeCap: number
  /** Where the slider may reach THIS round — the lifetime budget and the per-round step
   *  limit, whichever binds first. Always ≤ `abatementLifetimeCap`, and the server clamps
   *  to the same number. Sent alongside the lifetime cap so the screen can say that the
   *  rest of the budget is still available later rather than gone. */
  abatementRoundCeiling: number
  /**
   * Cost per tCO2 left uncovered at settlement.
   *
   * Sent to the player, not just the host, because the trade screen prices the third option
   * out loud: cover on the market, cut emissions, or leave it uncovered and pay this. A
   * student cannot weigh the first two without the third, and the client must not guess it —
   * the host can change it mid-game.
   *
   * It is NOT a price ceiling. An uncovered tonne is fined AND still carried as make-good
   * debt (see `settleYear`), so paying the fine does not discharge the obligation.
   */
  penaltyRate: number
  /**
   * Whether this mode runs a sealed-bid auction at the cap stage.
   *
   * Asked of the mechanism rather than derived from `capMode` on the client, so a screen
   * showing the bid panel does not have to keep a list of which mode names have an auction —
   * two of them do now.
   */
  usesAuction: boolean
  /** Green subsidy announced or running — see SubsidyWindow. Null when there is none. */
  subsidy: SubsidyWindow | null
  /** The breakthrough that applies to THIS company, if any — see TechUnlock. */
  techUnlock: TechUnlock | null
  /**
   * The energy crisis running or just ended — see EnergyCrisis. Null when there is none.
   *
   * Sent whole rather than as a live/not-live flag because the screen has to say how many
   * rounds are left: `plannedEmission` already carries the raised number, so without the
   * window a student can see that their emissions jumped and has no way to know whether to
   * cover it by buying or by waiting it out. That choice is the event.
   */
  energyCrisis: EnergyCrisis | null
  /**
   * The rate cut, stripped of its mechanics — see `RateCutNotice`. The class gets the
   * headline and works the rest out from its own numbers.
   */
  rateCut: RateCutNotice | null
  /** Nuclear plants closing, announced or in force. */
  nuclearClosure: NuclearClosure | null
  /** Hybrid: the free allocation cut, announced or in force. */
  freeAllocationCut: FreeAllocationCut | null
  /** The borrowing cap the class voted in, if one passed. */
  borrowLimitRule: BorrowLimitRule | null
  /** The referendum running, or the last one held. */
  referendum: ReferendumView | null
  /**
   * The multiplier on what a retrofit costs THIS round: every discount in force, composed.
   *
   * Sent as a number rather than as the rules that produce it, for two reasons. The first is
   * the one `you.abatementFixedCost` already gives — the client must not be able to compute a
   * different figure from the one the server will charge, and it was previously re-deriving
   * the subsidy discount on its own. The second is this event: a covert discount cannot be
   * reconstructed client-side without shipping the class the magnitude it is not told.
   */
  abatementCostFactor: number
  /**
   * What this mode derives free credits from — see `CapMechanism.freeAllocation`.
   *
   * Sent for the same reason as `usesAuction`: screens that explain where a company's
   * allowances come from were switching on the mode NAME, so a new mode inherited whichever
   * branch it failed to match. The lobby told every class its ten-year history decided its
   * free credits, which is true only under grandfathering.
   */
  freeAllocationBasis: 'none' | 'history' | 'benchmark'
  /** Total supply on offer at this year's auction (= the residual cap under hybrid). */
  auctionSupply: number
  /** Uniform clearing price, once the auction has closed. */
  auctionPrice: number | null
  /**
   * The market has just opened and the auction's result is on everyone's screen: how much longer,
   * in ms. Null otherwise. Bots and agents wait the same time (`Session.auctionResultUntil`).
   */
  auctionResultMs: number | null
  /** Benchmark modes: this year's tightened benchmark for the player's sector. Under
   *  hybrid this is the FULL sector benchmark; `you.freeAllocation` is the share issued. */
  sectorBenchmark: number | null
  /** Benchmark modes: the sector average the benchmark is set against. */
  sectorAverage: number | null
  /** Previous settled year's discovered market price (VWAP) — a price signal. */
  prevMarketPrice: number | null
  /**
   * What the screen calls "last round's price": `prevMarketPrice`, and in the first round, when
   * there is none, the opening reference the bots start from (`Session.openingReference`, 25).
   * Without it a student opened round one with no price at all while the bots had one.
   *
   * A field of its own, not a fallback inside `prevMarketPrice`: the RL agents read that one, and
   * whether it is null, as inputs they were trained on.
   */
  referencePrice: number
  /** The last minutes of trading in the trade stage, the whole game once it has ended, else null. */
  priceChart: PriceChartView | null
  /** Live order-book market (visible during trade and once settled). */
  market: MarketView | null
  classAggregate: ClassAggregate | null
  leaderboard: LeaderboardRow[] | null // visible from yearSummary on
  you: YouView
}

export interface IndustryBreakdownRow {
  industry: Industry
  players: number
  allocated: number
  realized: number | null
}

export interface ClassAggregate {
  totalBaselineEmissions: number
  totalFreeAllocation: number | null
  totalRegulatorRequests: number | null
  submittedCount: number
  /** Σ expected emissions — the mean the class plans against, before realization. */
  totalExpected: number | null
  totalRealized: number | null
  /** Total cost accrued this year across the class (purchases + penalties). */
  totalCostThisYear: number | null
  industryBreakdown: IndustryBreakdownRow[]
  /** Total emissions vs cap per completed year, for the class chart. */
  yearHistory: { year: number; totalRealized: number; cap: number }[]
  /** Cost containment reserve this year: the pot it was sized at, and what it has sold.
   *  Both 0 when the reserve is disabled or the year opened with no shortfall. */
  reservePot: number
  reserveReleased: number
}

/** A trained RL agent the host can add in the lobby — see server/rl/models.ts. */
export interface RlModelInfo {
  id: string
  label: string
  /**
   * The regime it was trained under; it sits out rounds played under any other. `multi` was trained
   * in games whose regime changes and plays them all. Null if unreadable.
   */
  mode: CapMode | 'multi' | null
  /** Which checkpoint of its training run: 'best' or 'final'. */
  checkpoint: string | null
  stepsTrained: number | null
  /** Why this server cannot run it; null when it can. */
  error: string | null
}

export interface HostPlayerRow extends PublicPlayerInfo {
  /** Set when an RL agent plays this company — the model's id. */
  agentModel?: string
  baselineEmission: number
  windowSum: number
  score: number
  freeAllocation: number | null
  regulatorGranted: number | null
  /** Net credits bought (+) or sold (−) in the market this year. */
  traded: number | null
  abatement: number | null
  /** EU-ETS carry into this year: banked (+) or debt (−). */
  banked: number | null
  creditsHeld: number | null
  expectedEmission: number
  realized: number | null
  netPosition: number | null
  settlement: PlayerSettlement | null
}

/** One completed/in-progress year of a single company, for the host history view. */
export interface PlayerHistoryYear {
  year: number
  expected: number
  realized: number | null
  free: number
  regulatorGranted: number
  /** Net credits traded in the market (bought − sold). */
  traded: number
  abatement: number
  /** EU-ETS carry into this year: banked (+) or debt (−). */
  banked: number
  creditsHeld: number
  netPosition: number | null
  settlement: PlayerSettlement | null
  /** What playing this year perfectly would have cost — the benchmark behind the score. */
  optimalCost: number | null
  /** Value forgone on this year's retrofit decision. */
  investmentGap: number | null
  /** This year's ledger with the dice removed — see `Player.decisionScore`. */
  decisionCost: number | null
}

export interface HostSnapshot {
  role: 'host'
  roomCode: string
  capMode: CapMode | null
  phase: Phase
  currentYear: number
  players: HostPlayerRow[]
  classAggregate: ClassAggregate
  regulatorPool: number | null
  config: HostConfigView
  leaderboard: LeaderboardRow[]
  /** Whether this mode runs a cap-stage auction — see PlayerSnapshot.usesAuction. */
  usesAuction: boolean
  /** Green subsidy announced or running. */
  subsidy: SubsidyWindow | null
  /** Every breakthrough announced so far. */
  techUnlocks: TechUnlock[]
  /** The energy crisis running or just ended. */
  energyCrisis: EnergyCrisis | null
  /** The rate cut running or just ended, mechanics included — the host sees everything. */
  rateCut: RateCut | null
  nuclearClosure: NuclearClosure | null
  freeAllocationCut: FreeAllocationCut | null
  borrowLimitRule: BorrowLimitRule | null
  /** The referendum running or last held, with the live count while the vote is open. */
  referendum: ReferendumView | null
  /**
   * The round a shock triggered right now would open in — this one, or the next if this
   * round's emissions are already drawn. Computed by the server rather than inferred from
   * the phase, so a panel cannot name a round the server would not actually use. Shared by
   * every immediate event, because they all land by the same rule.
   */
  shockLandsIn: number
  /** The market-cornering screening list, newest flags first. */
  screening: ScreeningRow[]
  /** This year's clearing price (null before the auction closes). */
  auctionPrice: number | null
  /** How much longer the class is looking at the auction's result; see PlayerSnapshot. */
  auctionResultMs: number | null
  /** Previous settled year's discovered market price (VWAP) — a price signal. */
  prevMarketPrice: number | null
  /** What the players' chart shows in the trade stage, the whole game so far in every other one. */
  priceChart: PriceChartView
  /** Live order-book market. */
  market: MarketView | null
  /** Full year-by-year history per player (host-only). */
  playerHistory: Record<string, PlayerHistoryYear[]>
  /**
   * RL models on this server, sent while the mode can change (lobby and year summary): the lobby
   * adds agents from it, and the mode picker warns which modes would leave agents without a model.
   * Empty in every other phase.
   */
  rlModels: RlModelInfo[]
}

export type Snapshot = PlayerSnapshot | HostSnapshot
