import {
  BENCHMARK_STRINGENCY,
  DEFAULT_ABATEMENT,
  DEFAULT_BENCHMARK,
  INDUSTRIES,
  INDUSTRY_NAMES,
  type Industry,
} from '../constants'
import type { AbatementSpec } from '../engine/abatementModels'
import type { GameConfig } from './schema'

/**
 * The shipped configuration. Every value here reproduces exactly what the engine did
 * before the config refactor — the golden characterization test in
 * `server/__tests__/golden.spec.ts` is what proves it.
 *
 * Derived from the tables in `shared/constants.ts` wherever possible so the two can
 * never drift apart.
 */
export const DEFAULT_GAME_CONFIG: GameConfig = {
  session: {
    maxPlayers: 0, // no limit — see SessionLimits.maxPlayers
    maxNameLength: 40,
    endedGraceMs: 30 * 60_000, // 30 min
    idleTtlMs: 2 * 60 * 60_000, // 2 h
  },
  market: {
    penaltyRate: 100,
    /**
     * Year one opens at 0.25 × the fine — €25 — instead of half of it.
     *
     * With the agents' quote clamp in place this is the single strongest lever on where the
     * market STARTS: measured on a loose book, 0.20 opens at €15, 0.30 at €22, 0.40 at €28,
     * 0.50 at €35. Supply level and the LRF then decide where it ENDS. Half the fine put the
     * class in the target band on day one, which left the cap with nothing to teach.
     *
     * The calibrated auctioning setting is 0.15, not 0.25 — auctioning opens dearer than the
     * free-allocation modes at the same anchor because the primary auction prices before the
     * market does. One default cannot be both; this one matches grandfathering and
     * benchmarking, and the host panel's "Opening price anchor" field is where an auctioning
     * session moves it down.
     */
    openingReferenceFraction: 0.25,
    finalPriceFallbackFraction: 1,
    // Up to the whole of next year's share, as EU-ETS allowed within a trading period.
    borrowing: { enabled: true, limitFrac: 1 },
    // A cap of 7% of a company's planned emission if the class votes it in; a minute to talk
    // it over, fifteen seconds to vote.
    referendum: {
      borrowLimitFrac: 0.07,
      chatSeconds: 60,
      voteSeconds: 15,
      // The user's rule (2026-11-10): 70% the borrowing history, 30% the installed abatement.
      ruleWeights: { borrowing: 0.7, abatement: 0.3 },
      // σ of the borrowing part = half the proposed cap (the user, 2026-11-10).
      borrowingSpread: 0.5,
      abatementPivot: 0.5,
    },
    // The last ten prints of the previous year — where the market closed, not its yearly mean.
    referenceTrades: 10,
  },
  emissions: {
    industries: Object.fromEntries(
      INDUSTRY_NAMES.map((i) => [i, { ...INDUSTRIES[i] }]),
    ) as Record<Industry, { low: number; high: number }>,
    historyYears: 10,
    historyWindow: 10,
    baselineYear: 10,
    firstGameYear: 11,
    volatility: 0.08,
    generation: {
      declineLow: 0.05,
      declineHigh: 0.2,
      trendNoise: 0.03,
    },
    traderHistoryLevel: 0.1,
    // Ten percent above trend. Chosen against the shipped allocation, which issues the class
    // almost exactly what it needs in year one: 10% is enough to turn a balanced round short
    // and make the price move, and small enough that the gap stays inside what the class can
    // physically abate (`abatement.perRoundCap` allows a fifth of what is left uncut). A
    // shock the class cannot answer prices at the fine and stops being a market lesson.
    energyCrisis: { magnitude: 0.1 },
    // Two rounds of cheap credit. The two arms are deliberately close in size and opposite in
    // sign: 7% off a retrofit against 8% more to cover, so the net effect on a company
    // depends on whether it answers the shock by investing or by buying — which is the
    // decision the event exists to force, and the reason neither number is announced.
    rateCut: { rounds: 2, investmentDiscount: 0.07, demandIncrease: 0.08 },
    // Five percent more for every company, seven for Power & Utilities, which loses the
    // plants; announced a round ahead so covering early is an option (designed 2026-11-01).
    nuclear: { magnitude: 0.05, sectorMagnitude: { 'Power & Utilities': 0.07 }, leadRounds: 1 },
  },
  allocation: {
    // Grandfathering opens at the class's full baseline rather than 80% of it. The scarcity
    // now comes from the reduction factor below, which — unlike before — applies here too.
    freeCreditRatio: 1.0,
    benchmark: { ...DEFAULT_BENCHMARK },
    benchmarkStringency: BENCHMARK_STRINGENCY,
    // Just short of the class's need, which is what makes the auction a real auction: at a
    // ratio of 1.0 the pool is never fully subscribed, so it clears at the marginal BID and
    // the price it prints says nothing about scarcity. Measured bid-to-cover goes from 1.01
    // at 1.0 to 2.68 here.
    auctionCapRatio: 0.95,
    /**
     * Hybrid mode's free-allocation shares: two sectors cushioned, two paying for every
     * tonne, at a level where the mode is genuinely its own thing.
     *
     * The SHAPE is the teaching choice — only Power & Utilities and Heavy Materials receive
     * anything, and Power receives more, so the class can ask why the biggest emitter is
     * also the biggest beneficiary. The LEVEL is measured. `hybrid-share-sweep` put the
     * free half at these shares near a quarter of the cap; below about 10% of the cap the
     * price is within noise of pure auctioning (72.5 vs 72.7 at a uniform 0.05) and the
     * mode has nothing of its own to show.
     *
     * NOT a settled calibration: these shares and the scoring were tuned together and the
     * price path has to be re-measured whenever either moves. This table, not
     * `auctionCapRatio`, is the lever for the hybrid mode's stringency.
     */
    hybridFreeShare: {
      'Power & Utilities': 0.45,
      'Heavy Materials': 0.21,
      'Manufacturing & Chemicals': 0,
      Transport: 0,
    },
    // Half of every free share, for good, a round after it is announced (hybrid only).
    freeCut: { factor: 0.5, leadRounds: 1 },
    // The regulator will not sell more than 10% under what a tonne last traded at.
    auctionReserveFrac: 0.9,
    /**
     * −5%/yr.
     *
     * Softened twice: 0.84 held a clean path over ten years but compounded to under a tenth
     * of the opening supply by year fourteen, and 0.90 still ran the price past €200 in a
     * fourteen-year game. At 0.95 supply is still falling faster than the EU ETS tightens
     * (−2.2%/yr in phase 4, −4.3%/yr from 2024), which is the point — demand here falls on
     * its own as permanent capacity accumulates, so a flat cap would leave the class long.
     */
    capReductionFactor: 0.95,
    /**
     * Tightens 3.5%/yr while the class is still long, then eases off and finally reverses.
     *
     * The early rounds have to build the scarcity the game is about; the late ones have to
     * stop, or a fourteen-round game ends at €200 and a twenty-round game has no market left.
     * Flat from round 20 means the cap stops falling entirely — by then the class has spent
     * its abatement budget and the price should settle, not keep climbing.
     */
    capReductionSchedule: [
      { fromRound: 1, factor: 0.965 },
      { fromRound: 10, factor: 0.98 },
      { fromRound: 13, factor: 0.995 },
      // ABOVE 1 from round 17: the cap stops falling and starts LOOSENING, ~0.5%/yr and then
      // 1.5%/yr. Deliberate — by then the class has spent its abatement budget and cannot
      // respond to a tighter cap, so holding supply flat still tightens against a market that
      // can only get shorter. Validation permits factors above 1 for exactly this reason.
      { fromRound: 17, factor: 1.005 },
      { fromRound: 20, factor: 1.015 },
    ],
    /**
     * ON, which reverses the shipped asymmetry.
     *
     * Grandfathering used to be exempt, so its supply never tightened and the reduction
     * factor above did nothing at all in that mode. That was survivable when free credits
     * started at 80% of baseline and the class was short from year one. It is not survivable
     * now that they start at 100%: with the factor exempt, grandfathering would open with no
     * scarcity and never acquire any. The calibrated grandfathering candidate was measured
     * with this on, and is invalid without it.
     */
    applyLRFToGrandfathering: true,
    reserve: {
      enabled: true,
      basis: 'shortfall',
      triggerTrades: 5, // matches bots.marketMaker.recentTrades
      /**
       * Absolute euros, not fractions of penaltyRate: these are meaningful against the MAC
       * curves (every sector hits the 20% abatement cap between 25 and 70), not against the
       * fine.
       *
       * A rung's price effect comes from WHERE IT SITS, not from how much it sells: it is the
       * cheapest ask in the book while it rests, so it caps every print regardless of size.
       * Measured on an earlier ladder, halving the pot moved the price €2 while raising a rung
       * €10 moved it €6.
       *
       * The rungs used to start at €70 and run to €95 in four steps, sized for a €60-70 target
       * band. With prices now reaching three figures that ladder was spent late and did almost
       * nothing: under 5% of issuance, and 0% for the first five to seven rounds. Two rungs
       * that ratchet to 20% by €70, then `recurring` below, replaces it.
       */
      steps: [
        { triggerPrice: 65, cumulativeFraction: 0.1 },
        { triggerPrice: 70, cumulativeFraction: 0.2 },
      ],
      /**
       * From €78 on, 5% of the pot is offered again at €78 and again at €85 EVERY round.
       *
       * The ladder alone is spent once and then silent, which left the reserve supplying
       * under 5% of issuance and nothing at all in the rounds before the price reached its
       * first rung. A market that keeps climbing needs relief that keeps arriving.
       */
      recurring: {
        fromPrice: 78,
        offers: [
          { price: 78, fraction: 0.05 },
          { price: 85, fraction: 0.05 },
        ],
      },
      // Above the fine, every round, with no top: 1% of the year's issuance at 110, 2% at
      // 120, 3% at 130, … — the higher the price, the more is offered. Outside the pot, which
      // is 0 in almost every year the price is up there.
      openLadder: { fromPrice: 110, step: 10, fraction: 0.01, increment: 0.01 },
    },
  },
  abatement: {
    // The game has always used the linear MAC; the other models exist for scenarios.
    sectors: Object.fromEntries(
      INDUSTRY_NAMES.map((i) => [
        i,
        { model: 'linear', params: { ...DEFAULT_ABATEMENT[i] } } satisfies AbatementSpec,
      ]),
    ) as Record<Industry, AbatementSpec>,
    // A plant cannot switch itself off: 50% of its un-abated emissions is the most a company
    // can ever cut, across the whole game. Applies to every cap mechanism.
    lifetimeCap: 0.5,
    // ...and no more than a fifth of what is still uncut in any single round. The two
    // ceilings multiply out to 20% / 36% / 48.8% / 50%, so the lifetime budget takes four
    // rounds to spend instead of arriving whole in round three. See `perRoundCap`.
    perRoundCap: 0.2,
    // 4–10% of what a full lifetime install costs per tonne of baseline (14.4–38.8 by
    // sector), so a second step costs a few percent more rather than a fortune — but it
    // still exceeds the variable cost of a *small* step (a 10% Power cut is 1.375/t),
    // which is exactly the nibbling it exists to discourage.
    fixedCostPerTonneBaseline: 1.5,
    // A quarter off, announced two rounds ahead. The size is the instructor's lever and
    // the lag is what makes it a decision — see `subsidy` in the schema.
    subsidy: { discount: 0.25, leadRounds: 2 },
    // Raises the budget to 70% — the ceiling is what killed the ten-round game, where the
    // class spent its 50% by round four and then had nothing left to decide. Immediate by
    // default: unlike the subsidy, the point here is to reopen a decision, not to make the
    // class wait for it.
    tech: { lifetimeCap: 0.7, leadRounds: 0 },
    // Agents only. Long enough that a genuine retrofit pays back, short enough that they
    // will not buy capacity on a single year's price spike.
    investmentHorizon: 3,
  },
  scoring: {
    // Equal billing. The game is called cap AND trade; a student who reads the market
    // perfectly and never retrofits should not be able to top the table, and neither
    // should one who retrofits perfectly and hands the market its money.
    investmentWeight: 1,
    /**
     * Measured, over 2 000 simulated students across the four regimes on the balanced
     * 10-year population. The combined gap separates the behaviour archetypes cleanly —
     * median 70 €/t of baseline for `rational`, 109 `hedger`, 172 `opportunist`, 787
     * `passive` — and at this scale that becomes 63 / 48 / 32 / 1 points, with the class
     * median at 43 and the 90th percentile at 77.
     *
     * Chosen so a competent player lands in the 60s-70s rather than at 100: the top of the
     * scale is reserved for play with genuinely nothing left on the table, and a student who
     * never trades scores near zero, which is the honest reading of doing nothing.
     *
     * It is denominated in euros per tonne, so it moves with `market.penaltyRate` and the
     * price level. A session that changes the fine substantially should re-measure rather
     * than assume this still lands where it did.
     */
    pointsScale: 150,
  },
  bots: {
    // `underAuction` ships OFF: it changes who holds the opening book under auctioning, and
    // that is a calibration decision, not a default. Turn it on to measure it.
    seed: { marketMakerFrac: 0.18, speculatorFlat: 20, underAuction: false },
    maxStep: 40,
    minPrice: 0.5,
    // The auction's reference point: 80% last round + 15% the one before + 5% the one before
    // that + a tenth of the last change; early rounds use the weights of the rounds they have.
    // It was 50/30/20 until 2026-12-31. As the price rises, bids that far behind it fall under the
    // auction's reserve price, a fifth of the credits goes unsold and the market jumps: over 96
    // simulated games of a class with students the dearest round averaged 123 €, now 85 €.
    reference: { enabled: true, weights: [0.8, 0.15, 0.05], trend: 0.1, missing: 'renormalize' },
    // Five steps, one σ apart, around each bot's bid (server/bots/sweepShape.ts).
    //  - compliance, 'coverFirst': its old bid stays whole on top — a firm that must cover never
    //    wins less than it did — and 10% more is bid on four steps 7.5% apart below it, thinning
    //    out (55/24/13/8%): it banks a little when the auction is cheap. Measured over 30
    //    simulated auctioning games, 10% keeps prices rising with the tightening cap as the single
    //    bid did (round 6: 102 vs 116) with the auction a little nearer the market (21% vs 22%
    //    apart; hybrid 20% vs 24%); 40% makes prices fall. A centred sweep instead made these
    //    firms lose their low steps, end the round short, and bid the market to twice the fine.
    //  - market makers σ 0.05, centred, skew +1: tight, they must win their book.
    //  - speculators σ 0.12, centred, skew −2: a bargain tranche at lower prices.
    //  - planners bid a single step (spread 0): they are told what they need, not where the price is.
    //  - noise σ 0.15, centred, symmetric. For scale: the market lands ~22% (median) from the
    //    auction reference.
    sweep: {
      steps: 5,
      shape: 'normal',
      spread: { compliance: 0.075, planner: 0, marketMaker: 0.05, speculator: 0.12, noise: 0.15 },
      skew: { compliance: 2, planner: 0, marketMaker: 1, speculator: -2, noise: 0 },
      placement: { compliance: 'coverFirst', planner: 'centred', marketMaker: 'centred', speculator: 'centred', noise: 'centred' },
      bank: { compliance: 0.1, planner: 0, marketMaker: 0, speculator: 0, noise: 0 },
    },
    sigma: { compliance: 0.05, planner: 0, marketMaker: 0.08, speculator: 0.12, noise: 0.2 },
    marketMaker: {
      minMargin: 2.5,
      spreadFrac: 0.06,
      skew: 0.04,
      skewCapFrac: 0.4,
      // The makers hold no emission permit obligation of their own, so every tonne they win
      // at the auction leaves circulation until they choose to offer it back — and measured,
      // they choose slowly: four makers took 18% of the round-1 pool and were still sitting
      // on ~6 000 tonnes in round 10, shedding ~250 a year, while the class ran 1-4% short
      // every round. Sizing the book at 8% leaves the other 10 points of the pool to be won
      // by companies that actually have to surrender it.
      invFrac: 0.08,
      quoteSize: 15,
      // A fifth of the excess per tick, cut at `maxStep`. See `excessShedFrac`.
      excessShedFrac: 0.2,
      // The instructor's rule (2026-12-31): 10% above last round's close brings out 30% of the
      // stock, 20% another 30%. In the same games it takes the dearest round from 85 to 77 €. In a
      // room full of RL agents it does not move the price: they buy the stock up early.
      release: [{ rise: 0.1, share: 0.3 }, { rise: 0.2, share: 0.3 }],
      // Three passes. The maker two-sides a book twenty compliance bots trade into, so one
      // pass per tick left it permanently behind the market it is supposed to be making.
      actionsPerTick: 3,
      bandFrac: 0.05,
      recentTrades: 5,
      // A quarter of the simulator's 12-tick window. The maker is silent while the class
      // opens the year, then quotes for the rest of it.
      quietTicks: 3,
      auctionPremium: 0.05,
    },
    speculator: { size: 10, initialInventory: 20, momentumEps: 0.01 },
    noise: {
      // A small emitter (2026-11-13). It asks for what it needs; `size` is a wrong-side slip.
      emission: 20,
      size: 4,
      errorRate: 0.25,
      skipRate: 0.2,
      priceJitter: 0.25,
      auctionJitter: 0.1,
      sizeJitter: 0.5,
    },
    // Measured in rl/ against the trained agents. 1.65 is a hair above the most those bid, and tick 8
    // is 20 s into the market.
    planner: { bidAt: 1.65, coverAt: 1.1, coverFrom: 0.6, firstCoverTick: 8 },
    // minTradeSize is TONNES and does not scale with money; priceStep is money.
    // debtPush 1: bid in proportion — a carried shortfall of half this year's emission bids 1.5×.
    compliance: { minTradeSize: 0.5, priceStep: 0.5, coverTarget: 1.1, auctionBandFrac: 0.15, debtPush: 1 },
    fixes: {
      noiseAbatement: false,
      // ON. `reservationPrice` returns the ceiling outright at rCover >= 1, and under
      // auctioning EVERY firm holds nothing at the cap stage — so with this off, every
      // compliance bot bid the ceiling at every auction and the auction price carried no
      // information about scarcity at all. It also short-circuits before the lifetime-cap
      // branch, which made the whole auction rationalisation a no-op.
      complianceReservation: true,
      // ON by default. Without these the makers re-buy their whole target inventory at every
      // auction and each one sizes it off the entire pool, so four of them took 72% of the
      // cap every year and sat on it — 154k credits by year 20, seven times one year's
      // issuance, while emitters bid the price to the ceiling for want of a seller.
      //
      // `marketMakerIncrementalBid` was turned OFF for a while because bidding the gap
      // stopped the maker bidding at all once its target was met, and the offer side of the
      // book drained. That measurement was taken before `marketMaker.excessShedFrac` existed:
      // a maker at target quoted 15 tonnes a tick, so it never fell BACK below target and
      // never re-bid. Now that it sheds its excess it does, and the objection no longer
      // reproduces — measured over 12 seeds on the hybrid population, holdings at year 20 go
      // from 10 299 (nine times target) to 1 044 (one times target), yearly auction take from
      // 1 161 to 181, and traded volume falls only 6% (1 374 → 1 285/yr). Price eases 63.8 →
      // 60.9, which is the maker no longer absorbing supply it could not resell.
      //
      // The two belong together: shedding without this refills the inventory every auction,
      // and this without shedding retires the maker after round one.
      marketMakerIncrementalBid: true,
      marketMakerShareByCount: true,
      // ON. The fine is NOT a ceiling and the engine never treated it as one: an uncovered
      // tonne is fined AND still carried as make-good debt (see `settleYear`), so the true
      // cost of defaulting is the fine PLUS buying that tonne later. Clamping every agent at
      // `penaltyRate` imposed a ceiling the economics does not justify, and it was the only
      // thing keeping a genuinely uncoverable shortage from pricing above the fine.
      //
      // Measured cost of turning it on: the price runs above 100 in the late years of a tight
      // run (peak ~120 in the phase-anchor sweep), so a target band whose top sits at the
      // fine can no longer be held by the clamp. That is the point — the band now has to be
      // held by supply, not by an artificial cap.
      ceilingIncludesCarry: true,
    },
  },
  // Thresholds chosen on simulated games (rl/screening.ipynb) so that ordinary hedging and
  // profitable selling are not flagged: 1.5× the need (bots buy up to 1.1×–1.5× as a matter
  // of course), resale of half of what was acquired, and both kinds of signal at once.
  screening: {
    enabled: true,
    overNeed: 1.5,
    minAuctionShare: 0.02,
    auctionShare: 0.25,
    heldShare: 0.15,
    resaleShare: 0.5,
    resaleMarkup: 1.2,
    sellerShare: 0.3,
    spike: 1.5,
    holdRounds: 2,
    keepMultiple: 1.3,
    // Active screening (2026-11-18). Return the extra profit and pay 3× it on top.
    fineMultiple: 3,
    // Provisional bands, before calibration. Stock 0.2 above the 1.3 line = holding 1.5× its
    // need through purchases (the old `overNeed`); 1.7 = 3×. Profit 150 €/t of baseline is one
    // `pointsScale`: enough to multiply a leaderboard score by e.
    yellowExcess: 0.2,
    redExcess: 1.7,
    yellowProfit: 15,
    redProfit: 150,
  },
}
