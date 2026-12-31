import type { Industry } from '../constants'
import type { AbatementSpec } from '../engine/abatementModels'
import type { BotType } from '../types'

/**
 * Every tunable number in the game, in one place.
 *
 * Before this existed the knobs were scattered across `shared/constants.ts`, module-level
 * consts in `server/bots/types.ts`, and inline literals in the engine and the bots — which
 * meant a question like "what happens if abatement is much dearer?" could not be asked
 * without editing the engine. A `Session` now takes a `DeepPartial<GameConfig>` override,
 * so a simulation scenario declares whatever it wants to vary and inherits the rest.
 *
 * This type is NOT sent over the wire — the host snapshot carries a narrow derived view
 * (`HostConfigView`) instead, because it is rebuilt and pushed to every socket on every
 * bot tick.
 */
export interface GameConfig {
  session: SessionLimits
  market: MarketConfig
  emissions: EmissionsConfig
  allocation: AllocationConfig
  abatement: AbatementConfig
  scoring: ScoringConfig
  bots: BotsConfig
  screening: ScreeningConfig
}

/**
 * Market-cornering screening (shared/engine/screening.ts). At every round's close the engine
 * flags companies that both concentrated supply and exploited it; they go on the instructor's
 * list and are told they are under screening. Only the instructor can act on it.
 */
export interface ScreeningConfig {
  enabled: boolean
  /** Auction award above this × what it still had to cover counts as concentration. */
  overNeed: number
  /** An auction award below this share of the supply is never "concentrated". */
  minAuctionShare: number
  /** This share of the auction supply or more counts as concentration. */
  auctionShare: number
  /** This share of the credits in circulation (and > overNeed × its emission) counts too. */
  heldShare: number
  /** Reselling this share of what it acquired or more… */
  resaleShare: number
  /** …at this multiple of the reference or more counts as exploitation. */
  resaleMarkup: number
  /** Making this share of the round's sales or more… */
  sellerShare: number
  /** …while the price runs to this multiple of the reference counts too. */
  spike: number
  /** Rounds a company stays on the list after the last round it was flagged in. */
  holdRounds: number
  /**
   * A penalty takes back what it holds above this × its planned emission, and the regulator
   * offers it to the market at the lowest of the round's auction price, its recent prints and
   * last round's close (never above the fine) — a price the cornering cannot have pushed up.
   */
  keepMultiple: number
  /**
   * Active screening (2026-11-18, the user's design after MAR): a penalty also returns the extra
   * profit the company made selling stock it bought above `keepMultiple` × its need, plus this ×
   * that profit as a fine. Charged to both `score` and `decisionScore`, so it reaches the
   * leaderboard. 3 = MAR's floor for the maximum fine.
   */
  fineMultiple: number
  /**
   * The host list's colour bands (shared/engine/screening.ts `stockSignals`). Stock: tonnes bought
   * above the keep line ÷ planned emission. Profit: open extra profit ÷ baseline emission, € per
   * tonne. Yellow = watch, red = should be penalised. Provisional: to be calibrated on simulated
   * normal play (yellow ≈ its 99th percentile, red above anything normal play reaches).
   */
  yellowExcess: number
  redExcess: number
  yellowProfit: number
  redProfit: number
}

/**
 * How the leaderboard turns two cost gaps into one number a student can read.
 *
 * The gaps themselves are engine output and not configurable — what lives here is the
 * editorial part: how much the investment decision counts relative to the trading one, and
 * how steeply points fall away from perfect play.
 */
export interface ScoringConfig {
  /**
   * Weight on the investment gap relative to the trading gap, which is fixed at 1.
   *
   * Both arrive in the same units (euros per tonne of baseline emission), so this is a
   * straight statement of what the game is about. Below 1 the market is the lesson and the
   * retrofit is a side quest; at 1 they are equal; above 1 a class is being told that what
   * it builds matters more than what it trades. Set 0 to score trading alone, which is what
   * every session before this one did.
   */
  investmentWeight: number
  /**
   * The combined gap, in euros per tonne of baseline, at which a player scores 100/e ≈ 37
   * points. Twice this scores ≈ 13, three times ≈ 5.
   *
   * An exponential rather than a linear scale for one reason: a linear map needs a WORST
   * case to divide by, and the worst case in this game is unbounded (a company can default
   * on everything, every year, at any price). Anchoring on the good end instead means the
   * scale never has to be re-chosen because one student had a catastrophic round, and the
   * top of the table — where the interesting differences are — keeps its resolution.
   */
  pointsScale: number
}

export interface SessionLimits {
  /**
    * Session capacity — bots and humans share it. **0 means no limit**, which is the
    * shipped default: the real ceiling is the broadcast cost, not a fixed number.
    * Set a positive value to cap a room deliberately.
    */
  maxPlayers: number
  /** Max characters in a player name. */
  maxNameLength: number
  /**
   * How long a finished room is kept after `endGame` before the store drops it — long
   * enough that everyone can still read the final leaderboard.
   */
  endedGraceMs: number
  /** How long a room with nobody connected is kept before the store drops it. */
  idleTtlMs: number
}

export interface MarketConfig {
  /** Cost per tCO2 left uncovered at settlement — the effective ceiling on the price. */
  penaltyRate: number
  /**
   * Opening reference price when nothing has traded yet, as a fraction of `penaltyRate`
   * (was the literal `penaltyRate / 2`). This is the highest-leverage number in the game
   * after the penalty itself: it seeds every bot's anchor, the trader-bot seed price, and
   * the benchmarking primary price in year one.
   */
  openingReferenceFraction: number
  /** End-of-game carry monetization fallback, as a fraction of `penaltyRate`. */
  finalPriceFallbackFraction: number
  /**
   * Borrowing: a company short at settlement may cover the shortfall from NEXT year's share
   * instead of paying the fine on it. The share is its slice of next year's auction supply
   * (by baseline) under a regime that runs an auction, and its next free allocation otherwise.
   *
   * Borrowed tonnes are not a gift: they carry into next year as debt exactly like any other
   * shortfall — only the penalty is waived — and a debt still open when the game ends is
   * settled at the final market price. Each company opts in or out every year; the option
   * starts out selected.
   */
  borrowing: {
    enabled: boolean
    /** Most a company may borrow, as a fraction of that share. `null` = no limit. */
    limitFrac: number | null
  }
  /**
   * The borrowing referendum the instructor can call in a year summary (`Session.openReferendum`):
   * the class talks for `chatSeconds`, then votes for `voteSeconds`. If it passes, from the next
   * round on no company may borrow more than `borrowLimitFrac` of its planned emission; whatever
   * a shortfall exceeds that by is fined that round, as any shortfall beyond the room already is.
   */
  referendum: {
    borrowLimitFrac: number
    chatSeconds: number
    voteSeconds: number
    /**
     * How a company that does not vote by hand is voted for (bots, rule-based students, RL
     * agents; `ruleVote`). The vote is DRAWN at
     *
     *   P(yes) = (borrowing·B + abatement·A) / (borrowing + abatement)
     *
     * B = 1 − Φ((average borrowing − cap) / σ), the company's average borrowing share
     * (`averageBorrowShare`) against the proposed cap on a normal curve: ½ right at the cap,
     * toward 1 below it, toward 0 above it; σ is `borrowingSpread` × the cap. A is its lean from
     * installed abatement (`abatementPivot`). The weights are normalised, so only their ratio
     * matters; one of them may be 0.
     */
    ruleWeights: { borrowing: number; abatement: number }
    /**
     * The width σ of the borrowing part's normal curve, as a multiple of the proposed cap, so it
     * follows a cap the host changes. At 0.5 and a 7% cap: σ = 3.5 points, so B is 0.84 at 3.5%
     * average borrowing, ½ at 7% and 0.16 at 10.5%.
     */
    borrowingSpread: number
    /**
     * The installed abatement capacity (`Player.abatementCommitted`, a fraction of un-abated
     * emission) at which the abatement lean A is even (½). Linear on each side: 0 installed
     * leans fully to no (A = 0), full capacity fully to yes (A = 1). With the shipped lifetime
     * cap of 0.5 the pivot is reached only at the cap (or beyond it after the technology event).
     */
    abatementPivot: number
  }
  /**
   * How many of the PREVIOUS year's closing prints the next year's reference price averages
   * over, volume-weighted.
   *
   * The reference seeds every bot's anchor and the auction's opening bid, so it decides where
   * a year starts. It used to be the whole previous year's VWAP, which in a volatile year is
   * an average of prices nobody was still paying by the close — a year that ran 40 → 190 → 90
   * handed the next one a number matching none of those phases.
   */
  referenceTrades: number
}

export interface EmissionsConfig {
  /** Per-sector range the generated history is drawn from. (was `INDUSTRIES`) */
  industries: Record<Industry, { low: number; high: number }>
  /** Length of the generated pre-game history. */
  historyYears: number
  /** Grandfathering's moving window. */
  historyWindow: number
  /** Which year counts as the baseline for Σbaseline and leaderboard normalization. */
  baselineYear: number
  /** First playable year — also the exponent origin for the cap reduction factor. */
  firstGameYear: number
  /** σ of the realization draw, as a fraction of the mean. (was `EMISSION_VOLATILITY`) */
  volatility: number
  generation: {
    /** oldest = latest × (1 + U(declineLow, declineHigh)) */
    declineLow: number
    declineHigh: number
    /** N(0, trendNoise × latest) applied to each point of the trend. */
    trendNoise: number
  }
  /** Flat per-year history level given to pure-trader bots (they barely emit). */
  traderHistoryLevel: number
  /**
   * The energy crisis event: a demand shock that raises what every company emits, for a
   * window the instructor sets when declaring it.
   *
   * Deliberately CLASS-WIDE and symmetric, and that is what keeps it a shock rather than a
   * dice roll — it moves the landscape everyone trades in without picking a winner. It is
   * also the one event that lands IMMEDIATELY, which is the opposite of `abatement.subsidy`
   * on purpose: a subsidy announced ahead of time is an option to be timed, while a crisis
   * nobody could position for is precisely the thing a cap-and-trade scheme claims to
   * absorb. The class finds out by watching what its own gap does.
   *
   * `magnitude` is a STEP, never a rate. Emissions rise by it once when the window opens,
   * hold there while it runs, and fall back by the same factor when it lifts — see
   * `Session.emissionFactorFor` for why a standing multiplier would compound instead.
   */
  energyCrisis: {
    /** Share emissions rise by while it runs. 0.1 = ten percent above trend. */
    magnitude: number
  }
  /**
   * The interest-rate cut: cheap credit, which makes capital projects cheaper and demand —
   * and so emissions — higher, for a fixed window.
   *
   * **The covert event.** Every other event on the host menu states its mechanics to the
   * class; this one states only the headline, and the two arms are never linked on a player's
   * screen. A student sees their retrofit quote come down and their expected emissions go up,
   * and has to work out that both came from the same announcement. That inference is the
   * lesson — a macro shock reaches a carbon market through more than one channel at once, and
   * the channels pull in opposite directions.
   *
   * It lives here next to `energyCrisis` because the arm the class feels FIRST is the demand
   * one, and the two must compose through the same telescoping level (see
   * `Session.emissionLevel`). Its other arm multiplies into `Session.installCostFactor`
   * alongside `abatement.subsidy`.
   *
   * `rounds` is fixed rather than host-chosen, unlike the energy crisis: a rate cycle is not
   * something a central bank announces the end of, and leaving the length out of the host's
   * hands keeps the event a single button rather than a dial.
   */
  rateCut: {
    /** How many rounds it runs, counted from the round it is triggered in. */
    rounds: number
    /** Share off the cost of installing abatement capacity. 0.07 = seven percent cheaper. */
    investmentDiscount: number
    /** Share expected emissions rise by, from the demand the cheap credit creates. */
    demandIncrease: number
  }
  /**
   * Nuclear plants closing: carbon-free baseload leaves the grid for good and fossil plants fill
   * the gap. Every company emits `magnitude` more from the round it lands in, a sector listed in
   * `sectorMagnitude` its own figure instead — Power & Utilities carries the grid.
   *
   * PERMANENT, unlike the energy crisis: one step up, no step back down. Announced
   * `leadRounds` ahead so the class can cover or abate before it bites. It composes with the
   * other demand shocks through the same telescoping level (`Session.emissionLevel`).
   */
  nuclear: {
    magnitude: number
    sectorMagnitude: Partial<Record<Industry, number>>
    leadRounds: number
  }
}

export interface ReserveStep {
  /** Market price at or above which this rung unlocks — AND the price it offers at (€/t). */
  triggerPrice: number
  /** Cumulative share of the base releasable once this rung is unlocked (0..1]. */
  cumulativeFraction: number
}

/**
 * Cost containment reserve: a finite pot of extra allowances the regulator offers into the
 * market as the price climbs, in steps. Modelled on RGGI's CCR.
 *
 * It exists because a shortage larger than the class can physically abate
 * (`abatement.lifetimeCap`) is otherwise uncoverable — the price simply pins to the fine and
 * there is nothing to buy at any price. It is a *secondary* mechanism: sized to relieve a
 * squeeze, not to set the price.
 */
export interface ReserveConfig {
  /**
   * The POT on or off: the ladder (`steps`) and the repeating top-up (`recurring`). The host's
   * "Price reserve" switch sets it. It does NOT stop `openLadder` above the fine (2026-11-16):
   * with that ladder off as well, the leaderboard exploit came back (CLAUDE.md §5, precaution
   * notes).
   */
  enabled: boolean
  /**
   * What the pot is a share of, recomputed at each year open.
   * `shortfall` = max(0, totalExpected − issuance); `need` = totalExpected.
   *
   * NOTE `shortfall` is ZERO under auctioning at `auctionCapRatio >= 1`, because supply is
   * issued equal to (or above) need — so the reserve is correctly inert there. Switch to
   * `need` if you want it armed in that case too.
   */
  basis: 'shortfall' | 'need'
  /** How many of this year's prints the trigger price averages over. */
  triggerTrades: number
  /**
   * The ladder, strictly increasing in both fields. The pot is the LAST rung's fraction —
   * there is deliberately no separate size knob, which could contradict the ladder.
   *
   * Strictly increasing is a requirement, not a style note: a rung whose cumulative fraction
   * is at or below the one before it releases `ceiling − covered ≤ 0` and is silently inert.
   */
  steps: ReserveStep[]
  /**
   * A top-up that repeats EVERY round, once the price has climbed past `fromPrice`.
   *
   * The ladder above ratchets one way and then it is spent: a market that keeps climbing
   * gets nothing more from it, which is exactly when the relief is wanted. Measured on the
   * shipped ladder, the reserve supplied 0% of issuance for the first five to seven rounds
   * and never more than 5% after — it was, in practice, not a mechanism.
   *
   * This offers `fraction × base` at each listed price, once per round, for as long as the
   * price stays above `fromPrice`. Set `offers` empty to disable.
   */
  recurring: {
    fromPrice: number
    offers: { price: number; fraction: number }[]
  }
  /**
   * The open-ended ladder ABOVE THE FINE, offered again every round (the user, 2026-11-15).
   *
   * One rung every `step` euros from `fromPrice` up, with no top: 110, 120, 130, … The first
   * time a round's price reaches a rung, the reserve offers a share of that year's ISSUANCE
   * (free allocation + auction pool) at the rung's price. Each rung is offered once a round,
   * and all of them again the next round.
   *
   * THE HIGHER THE PRICE, THE MORE IS OFFERED (the user: "fiyat arttıkça ton da artacak"):
   * rung k (0, 1, 2, …) offers `fraction + k × increment` of the issuance, at most all of it.
   * At the shipped 1% + 1% a rung: 1% at 110, 2% at 120, 3% at 130, … `increment` 0 makes
   * every rung the same size.
   *
   * It is outside the pot, on purpose. The pot is a share of (need − issuance), and measured
   * over simulated games that is ZERO in 95–99% of the years the price is above the fine: the
   * squeeze there is the debt carried in from earlier rounds, which the pot does not see. So
   * this ladder is offered whatever the pot is, including in a year whose pot is 0.
   *
   * What it sells is supply on top of the cap. `fraction` 0 disables it. `enabled` (the host's
   * switch) does NOT: the ladder runs with the pot switched off (2026-11-16).
   */
  openLadder: {
    fromPrice: number
    step: number
    /** The first rung's share of the year's issuance. 0 turns the ladder off. */
    fraction: number
    /** What each further rung adds to that share. */
    increment: number
  }
}

export interface AllocationConfig {
  /** Grandfathering cap = this × Σbaseline. (was `FREE_CREDIT_RATIO`) */
  freeCreditRatio: number
  /** Benchmarking: free credits per company, by sector. Host-editable. */
  benchmark: Record<Industry, number>
  /** The default benchmark as a multiple of the sector average (1.119 = 12% above it,
   *  which the yearly cap reduction then tightens). Dead config — `benchmarkFor` reads
   *  `benchmark`, so the TABLE is what a scenario has to move. */
  benchmarkStringency: number
  /** Auction supply = this × Σbaseline. Host-editable. */
  auctionCapRatio: number
  /**
   * Hybrid mode: the share of its sector benchmark a company is issued FREE, per sector
   * (0..1). 1 issues the whole benchmark free, 0 issues nothing — that sector buys every
   * allowance at the auction. Host-editable.
   *
   * It multiplies `benchmark`, so the yearly cap reduction tightens the free allocation
   * exactly as it tightens it under benchmarking; and the result is DEDUCTED from the
   * auction pool rather than added on top of it, so the shares redistribute a fixed cap
   * instead of loosening it. See `shared/engine/hybrid.ts`.
   */
  hybridFreeShare: Record<Industry, number>
  /**
   * The free allocation cut the instructor can announce under hybrid (`Session.announceFreeCut`):
   * from `leadRounds` ahead on, every sector's free share is multiplied by `factor`, for good.
   * The cap does not move, so what is no longer given away is sold at the auction instead —
   * the shift from free allocation to auctioning the EU ETS made in Phase 3. Hybrid only:
   * under grandfathering or benchmarking there is no auction for the cut to go to.
   */
  freeCut: {
    factor: number
    leadRounds: number
  }
  /**
   * Auction reserve price, as a fraction of the reference (the previous round's closing
   * price). The regulator sells nothing below it.
   *
   * 0 disables it, which is what the engine did before — and an undersubscribed auction then
   * cleared at the lowest bid on the book, tying the whole year's anchor to whichever bot
   * happened to be least eager.
   */
  auctionReserveFrac: number
  /** Supply/benchmark shrinks by this factor each year (EU-ETS LRF); 1 = flat. */
  capReductionFactor: number
  /**
   * A DECELERATING tightening schedule: the factor in force from a given round onward.
   *
   * A single factor compounds, and compounding is what broke every long game. 0.84 left
   * supply under a tenth of its opening level by round fourteen; 0.90 still ran the price
   * past €200; 0.95 stopped the explosion but only by tightening so slowly that rounds two
   * to four collapsed to €13 before scarcity caught up. There is no constant that both
   * builds scarcity early and stops building it later, because a constant cannot do two
   * things.
   *
   * A schedule can: tighten hard while the class is long, then ease off as the cap starts to
   * bite, and go flat once the market should plateau. Entries are `{ fromRound, factor }`
   * with `fromRound` 1-based from the first game year; the factor applies from that round
   * until the next entry. Empty = use `capReductionFactor` for every round.
   */
  capReductionSchedule: { fromRound: number; factor: number }[]
  /**
   * Whether the LRF also tightens grandfathering. Defaults to `false`, preserving the
   * shipped asymmetry where only benchmarking and auctioning tighten; simulations turn it
   * on to compare the three modes on equal footing.
   */
  applyLRFToGrandfathering: boolean
  /** Price-triggered supply release. Applies to every cap mechanism. */
  reserve: ReserveConfig
}

export interface AbatementConfig {
  /** Per-sector marginal abatement cost curve. */
  sectors: Record<Industry, AbatementSpec>
  /**
   * The most of its own **un-abated** emissions a company may ever cut, as a fraction, over
   * the whole game. Not per year — abatement is installed capacity, and this is the budget.
   *
   * A real installation cannot go to zero: it can retrofit, switch fuel or cut output at
   * the margin, but the plant still has to run. Without this the optimum at a high enough
   * price is a 100% cut, which is both physically impossible and pedagogically wrong — it
   * makes the carbon price look like it can solve compliance on its own.
   *
   * This binds the slider a student sees and what `Session.setAbatement` will accept.
   * Lowering it mid-game binds future installs only: nothing is un-installed or refunded.
   *
   * (Was `maxFraction`, a per-year ceiling. Renamed rather than repurposed so that any
   * scenario file written against the old meaning fails loudly instead of lying.)
   */
  lifetimeCap: number
  /**
   * The most a company may cut **in one round**, as a share of the emissions it still has
   * left to cut. Composes MULTIPLICATIVELY with itself, so the two ceilings are independent
   * dials: the per-round one shapes the PATH, the lifetime one caps the DESTINATION.
   *
   * Retention after n rounds is `(1 − perRoundCap)^n`, and the lifetime cap stops it there.
   * At 0.2 and a lifetime cap of 0.5 the fastest legal path is
   *
   *     round 1 → 20%   round 2 → 36%   round 3 → 48.8%   round 4 → 50% (lifetime binds)
   *
   * because `0.8³ = 0.512` is still above the 0.5 floor and `0.8⁴ = 0.410` is not.
   *
   * WHY IT EXISTS. Measured on the shipped parameters without it, the class went 0% → 6% →
   * 40% and 70% of companies sat welded to the lifetime cap from round 3 to round 10. Once
   * a company is at the cap it cannot cut another tonne, so its willingness to pay for the
   * marginal credit is the fine rather than its own MAC — which is why the price flattened
   * at 83-95 for eight straight rounds and why loosening supply could not move it. Rounds
   * 4-10 were mechanically the same round repeated. Spreading the budget over rounds is
   * what gives the back half of the game a decision to make.
   *
   * Anchored to the level the ROUND OPENED at, never to the running committed level:
   * anchoring to the latter lets a company ratchet inside a single round (commit 20%, be
   * re-measured at 20%, commit 36%, …) and the cap would not bind at all.
   *
   * Set to 1 to disable and recover the old single-ceiling behaviour.
   */
  perRoundCap: number
  /**
   * Retrofit fee charged **on every install step**, multiplied by the company's
   * baseline-year emission. Paying it again for each step is what makes going in small
   * bites dearer than going once: 10% then 40% costs `2·fee + ∫₀^0.5`, where 50% in one
   * move costs `fee + ∫₀^0.5`.
   *
   * Scaled by the baseline rather than by current emissions on purpose. A flat fee would
   * be ~7× Transport's annual emission but ~2× Power's; and a fee tracking *current*
   * emissions would shrink after the first step, which would break that identity.
   */
  fixedCostPerTonneBaseline: number
  /**
   * The green subsidy the instructor can announce: a temporary discount on the cost of
   * installing abatement capacity.
   *
   * `leadRounds` is the announcement lag, and it is the whole point of the event rather
   * than a technicality. Announcing a discount that starts NOW is just a cheaper world;
   * announcing one that starts in two rounds creates a decision nobody has had to make so
   * far — retrofit at today's price, or wait and pay less for the same capacity a year
   * later than you wanted it. That is the option value a real subsidy programme creates,
   * and the reason this event was picked first.
   */
  subsidy: {
    /** Share taken off the install cost while it is running (0.25 = a quarter cheaper). */
    discount: number
    /** Rounds between the announcement and the first round it applies to. */
    leadRounds: number
  }
  /**
   * The technology breakthrough event: a higher ceiling on how much of its own emissions a
   * company may ever cut.
   *
   * `lifetimeCap` is what the budget is raised TO, not by — an unlock is a new ceiling, and
   * ceilings compose by taking the highest rather than by adding, so a company holding two
   * unlocks is not accidentally allowed to cut 140%.
   */
  tech: {
    /** The ceiling a breakthrough raises the lifetime budget to. */
    lifetimeCap: number
    /** Rounds between the announcement and the round it takes effect. 0 = immediately. */
    leadRounds: number
  }
  /**
   * How many years of savings an **agent** requires to cover an install before it will pay
   * the fee. Purely a bot/simulated-student parameter — the engine neither reads it nor
   * enforces any payback on a human, who is free to invest at any price.
   */
  investmentHorizon: number
}

export interface MarketMakerConfig {
  /** Absolute floor on the half-spread, and the profit margin over average cost. */
  minMargin: number
  /** Half-spread as a fraction of perceived value. */
  spreadFrac: number
  /** Price shift per unit of inventory deviation from target. */
  skew: number
  /** Skew is clamped to ±(this × penaltyRate). */
  skewCapFrac: number
  /** Target inventory = this × the credits in circulation. */
  invFrac: number
  /** Resting quote size each side — the floor, before any inventory shedding below. */
  quoteSize: number
  /**
   * Share of its EXCESS inventory (holdings above target) the maker adds to its ask each
   * tick, on top of `quoteSize`.
   *
   * Without this the maker cannot work off what it buys, and measured over ten years it did
   * not: it won ~1 100 tonnes at every auction and offered 15 at a time, so holdings ran
   * 1 042 → 10 677 while it emitted nothing. Four makers ended up sitting on more than a
   * year of the entire class's cap, and the end-of-game rule strands a surplus, so that
   * inventory was value destroyed rather than traded.
   *
   * A fraction rather than a fixed size so the shedding is proportional: a maker at target
   * quotes `quoteSize` and behaves exactly as before, and one holding a large excess offers
   * enough to clear it over the year instead of over a decade. 0 restores the old behaviour.
   *
   * `bots.maxStep` still cuts the order, so in practice a maker far above its target offers 40 t
   * at a time whatever this asks for. A large stock leaves through `release` instead.
   */
  excessShedFrac: number
  /**
   * Selling into a rise. For each step, once the recent price is `rise` above last round's close,
   * the maker offers `share` of its stock in ONE order at that price, which `maxStep` does not cut
   * and which waits there until it is sold. The stock is what it brought into the market above its
   * target, so steps of 0.3 and 0.3 give out at most 60% of it in a round. While the price is quiet
   * or falling it keeps its stock. Steps go from the smallest rise up; an empty list switches it off.
   */
  release: { rise: number; share: number }[]
  /**
   * How many times the maker acts per bot tick. 1 is one pass, like every other archetype.
   *
   * The maker is the only bot with a two-sided obligation — it has to re-price both legs and
   * take the opportunistic fills that keep the book tight — and at one pass per tick it was
   * being outnumbered by twenty compliance bots each working one side. Extra passes rebuild
   * the market view, so this is deliberately the ONLY archetype that gets them: the cost is
   * `makers × (actionsPerTick − 1)` extra view builds per tick, and only while the maker is
   * still finding something to do.
   */
  actionsPerTick: number
  /**
   * How far either quote may sit from the recent price, as a fraction. The maker buys within
   * `[ref × (1 − bandFrac), ref]` and sells within `[ref, ref × (1 + bandFrac)]`, so it can
   * never drag the market away from where it is actually trading — the failure the
   * inventory-skewed centre allowed, where a long maker's centre fell far below the market.
   */
  bandFrac: number
  /** How many recent trades the reference price averages over. */
  recentTrades: number
  /**
   * Trade-stage ticks the maker sits out at the start of each year, quoting nothing and
   * taking nothing.
   *
   * It exists so the class sets the opening price. A maker that quotes from tick one anchors
   * the year on last year's reference before any emitter has expressed what it needs, and
   * every other bot then prices off that anchor.
   */
  quietTicks: number
  /**
   * Premium over the reference the maker bids at the auction, as a fraction.
   *
   * The maker is buying a book to sell from, so it has to outbid the emitters that only want
   * to cover themselves — bidding at or under the reference (the previous rule) left it
   * winning 18% of the pool once and nothing afterwards.
   */
  auctionPremium: number
}

export interface BotsConfig {
  /** Opening book sold to pure traders when the mode has no primary auction. */
  seed: {
    /** Market maker seed = this × the class's free allocation. */
    marketMakerFrac: number
    /** Speculator seed, flat. */
    speculatorFlat: number
    /**
     * Also seed the traders under AUCTIONING, where they otherwise start with nothing and
     * must win the whole sell side at the auction.
     *
     * Measured, they do not: a maker fills its target once in year one (18% of the pool) and
     * then bids the gap, which is zero, so it never buys again — and its inventory drains
     * from 1662 to 651 tonnes over eight years while the offer side of the book thins out.
     * Auctioning carries about a quarter of benchmarking's sellable stock for this reason.
     *
     * Sized off the auction POOL rather than the free allocation, which is zero in this mode,
     * and charged at the clearing price like every other allowance bought at the cap stage —
     * the maker pays for its book, so its P&L stays comparable to a student's.
     */
    underAuction: boolean
  }
  /** Per-order quantity cap, so bots work positions gradually. */
  maxStep: number
  /** Minimum price a bot will ever quote — the effective tick floor. */
  minPrice: number
  /**
   * The reference point of the bots' AUCTION bids — what they expect a tonne to trade at this
   * round, before the round has a price of its own. A look back over the last rounds rather than
   * the last close alone, plus a short trend:
   *
   *   reference = Σ weights[k] × price(round − 1 − k)  +  trend × (price(round − 1) − price(round − 2))
   *
   * A round's price is its closing price (`market.referenceTrades` last prints, volume-weighted),
   * else its last trade, else its auction price. Before any round has a price — round 1 — it is
   * the opening value `market.penaltyRate × openingReferenceFraction`, as before.
   *
   * Used for the auction only. Trading, the bots' price ceiling, the players' screen, the auction
   * reserve and the RL agents' observation keep the plain previous close.
   */
  reference: {
    /** Off = the plain previous close, as before. */
    enabled: boolean
    /** Weight of the last round, the one before, … (meant to add up to 1). */
    weights: number[]
    /** Weight on the last round-to-round change (used once two rounds have a price). */
    trend: number
    /**
     * Rounds without a price yet (early in the game). `'renormalize'`: the weights are rescaled
     * over the rounds that have one, so round 2 anchors to round 1's close. `'opening'`: they
     * count at the opening value, which pulls the first rounds toward it.
     */
    missing: 'renormalize' | 'opening'
  }
  /**
   * Every bot's auction bid is a SWEEP around the price it would otherwise have bid: `steps`
   * steps one `spread` (σ, a fraction of that price) apart, centred on it, clipped to the bot's
   * price range — the same total quantity, spread over the steps by `shape`. See
   * server/bots/sweepShape.ts for why: the bid price is an estimate, and the quantity on each
   * step is the probability that the step's price is the right one.
   *
   *   'normal'  skew-normal shares with mean 0, so the average price paid stays the bid price;
   *             `skew` > 0 leaves a thin tail at higher prices (insurance: being short costs the
   *             fine), < 0 a tail at lower prices (a bargain tranche)
   *   'even'    the same quantity on every step
   *
   * One step, or a spread of 0, is the old single bid.
   */
  sweep: {
    steps: number
    shape: 'normal' | 'even'
    /** One step's width (σ), as a fraction of the bid price, per bot type. */
    spread: Record<BotType, number>
    /** Skew-normal shape α per bot type: 0 symmetric, + insurance tail high, − bargain tail low. */
    skew: Record<BotType, number>
    /**
     * Where the steps go, per bot type.
     *   'centred'    around the bid price, the quantity shared by `shape`/`skew` (same total)
     *   'coverFirst' the old bid stays whole as the top step; `bank` × that quantity more is bid
     *                on the steps below it, a half-normal tail that thins out as the price falls —
     *                a firm that must cover never wins less than before, and buys extra (banks)
     *                only when the auction clears cheap
     */
    placement: Record<BotType, 'centred' | 'coverFirst'>
    /** For 'coverFirst': the extra quantity bid below the old bid, as a fraction of it. */
    bank: Record<BotType, number>
  }
  /** Persistent personality price dispersion (σ), drawn once per bot. */
  sigma: Record<BotType, number>
  marketMaker: MarketMakerConfig
  speculator: {
    size: number
    /** Inventory bought at auction so it has something to sell. */
    initialInventory: number
    /** Price move fraction that triggers a momentum trade. */
    momentumEps: number
  }
  noise: {
    /**
     * A noise bot's emission, tonnes a year (2026-11-13). It sits in the `Noise` sector as a
     * small emitter: a flat history at this level, sized to its small orders (`size`) so it
     * can roughly cover itself. It used to draw a full industry history (150–1150 t) while
     * ordering 4 t lots, so it could never cover, rolled a growing debt, and the ledger's
     * yearly revaluation of that debt gave it points in the millions.
     */
    emission: number
    /**
     * The size of a wrong-side slip, tonnes (see `errorRate`). Until 2026-11-15 it was the size
     * of EVERY order; the bot now asks for what it needs (planned emission less what it holds,
     * a carried debt included) at the auction and in the market.
     */
    size: number
    /** Chance to take the wrong side for a tick, with one `size` lot. */
    errorRate: number
    /** Chance to idle a tick. */
    skipRate: number
    /** ±fraction of price jitter when trading. */
    priceJitter: number
    /** ±fraction of price jitter when bidding at auction. */
    auctionJitter: number
    /** A slip's size is multiplied by U(1 − sizeJitter, 1 + sizeJitter). */
    sizeJitter: number
  }
  /** The bot that only covers itself (server/bots/planner.ts). */
  planner: {
    /** Its auction bid, as a multiple of the previous round's closing price; never above the fine. */
    bidAt: number
    /** Its buy order in the market, as a multiple of the round's average price. */
    coverAt: number
    /** It starts buying this far into the shortest market so far, as a fraction of its length. */
    coverFrom: number
    /** The tick it starts on in its first market, whose length it cannot know. */
    firstCoverTick: number
  }
  compliance: {
    /** Dead band: ignore a gap smaller than this many tonnes. */
    minTradeSize: number
    /** How far inside its reservation/fair value it rests an order. */
    priceStep: number
    /**
     * How much cover the firm buys, as a multiple of what it must surrender. 1.1 = a 10%
     * buffer.
     *
     * Above 1 for a structural reason, not for realism. Under auctioning a compliance firm
     * starts every year holding nothing and bids for EXACTLY its residual, so the best
     * position it can reach is square — it is arithmetically incapable of holding a surplus,
     * and therefore of ever selling. Measured over six years: 1477 tonnes of buy orders,
     * ZERO sell orders, zero firms ever long. That leaves the entire offer side to the market
     * makers, and the book goes one-sided.
     *
     * The buffer makes an emitter a potential seller. It becomes sellable exactly when the
     * firm's need falls — it installed capacity, or its emissions drifted down — which under
     * a tightening cap is when the market most needs an offer.
     */
    coverTarget: number
    /**
     * How far an auction bid may sit from the market price, as a fraction either side.
     *
     * The auction and the order book must not drift apart. Left unbounded, a firm bidding its
     * own reservation produced a clearing price of 43 while the book traded at 120 — every
     * winner collected a 77 euro arbitrage nobody competed for. Bidding the plain market price
     * instead removed the arbitrage but made demand perfectly inelastic, so the clearing price
     * stopped responding to scarcity at all.
     *
     * A band gives both: the price is anchored to what a tonne last traded at, and a firm that
     * is short still bids the top of the band while a comfortable one bids the bottom. The
     * uniform-price auction then clears inside the band, near the market, with the position
     * still visible in where it lands.
     */
    auctionBandFrac: number
    /**
     * How much harder a firm bids in the market for every tonne it carried in short from last
     * round, relative to this round's planned emission: its buy price is
     *
     *   reservation × (1 + debtPush × carried shortfall / planned emission)
     *
     * capped at the bots' price ceiling. A firm that rolled a debt into this round owes those
     * tonnes on top of this year's — its plain reservation (the cost of cutting the tonne itself,
     * which only arrives next year) underprices them. 0 = no push.
     */
    debtPush: number
  }
  /**
   * Corrections to bot behaviour, each off by default so the shipped game is unchanged and
   * a calibration sweep can measure before and after on the same seeds. Turn one on only
   * with evidence — see sim/sweeps/price-calibration.ts.
   */
  fixes: {
    /**
     * Whether the noise bot ever invests in abatement capacity.
     *
     * It used to guard a plain bug: the bot sized its order as `expected × (1 − r*) − held`
     * but never called setAbatement, so it traded as if it had cut while its recorded
     * abatement stayed 0, and was short by `expected × r*` at every settlement. That is
     * gone — sizing reads `plannedEmission`, which cannot disagree with the engine.
     *
     * What is left is a behavioural question worth being able to answer both ways: is a
     * careless trader also a firm that never retrofits? Off means it trades badly AND never
     * decarbonises, which is a coherent archetype, not a defect.
     *
     * NO EFFECT since 2026-11-13: noise bots sit in the `Noise` sector, which has no abatement
     * curve, so they never install either way. Kept so old sweeps still parse.
     */
    noiseAbatement: boolean
    /**
     * `reservationPrice` returns penaltyRate outright at `rCover >= 1`, i.e. whenever the
     * firm holds nothing. Under auctioning that is the normal state, so the bot bids the
     * ceiling on the first tick. At exactly rCover === 1 the right answer is the cost of a
     * full cut, min(P, MAC(1)) = a + b.
     */
    complianceReservation: boolean
    /**
     * The market maker's auction bid is a target inventory *level* submitted as an
     * incremental *purchase* every year, with no `− held` term, so its holdings compound
     * without bound. Bid the gap to target instead.
     *
     * Only coherent together with `marketMaker.excessShedFrac`: on its own, bidding the gap
     * retires the maker the first time it reaches target. Off, the maker hoards.
     */
    marketMakerIncrementalBid: boolean
    /**
     * Each market maker targets `invFrac × circulatingCap()` independently, so N makers
     * chase N × 18% of the whole pool. Divide the target by the number of makers.
     */
    marketMakerShareByCount: boolean
    /**
     * Every agent clamps its own quote to `penaltyRate`, which puts an artificial ceiling on
     * the market that the engine itself does not impose — and that the economics does not
     * justify, because the fine does not discharge the obligation (see `settleYear`): an
     * uncovered tonne is fined AND carried as make-good debt. The true cost of defaulting is
     * the fine PLUS settling the same tonne later, so willingness to pay sits above the fine.
     *
     * With this on, the agents' quote ceiling becomes `penaltyRate + referencePrice` — a
     * one-period approximation of that carry. It is what lets a genuinely uncoverable
     * shortage price above the fine instead of pinning just under it.
     */
    ceilingIncludesCarry: boolean
  }
}
