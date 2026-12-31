import { INDUSTRY_NAMES } from '../constants'
import { ABATEMENT_MODELS, parseSpec } from '../engine/abatementModels'
import { DEFAULT_GAME_CONFIG } from './defaults'
import type { GameConfig } from './schema'

export type DeepPartial<T> = T extends readonly (infer U)[]
  ? readonly U[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Recursive merge of an override onto a base.
 *
 * Two properties matter here and are covered by tests:
 *  - **Always clones.** `Session.updateSettings` mutates `config.allocation.benchmark[i]`
 *    in place. If a resolved config aliased `DEFAULT_GAME_CONFIG`, one classroom's host
 *    edit would leak into every other live session AND into the module default.
 *  - **Arrays are replaced wholesale**, never merged element-wise. Merging a 3-band
 *    tiered abatement curve onto a 4-band default would silently produce a curve that
 *    is neither.
 *
 * `Record<Industry, …>` maps are plain objects, so they merge key by key — overriding
 * one sector's benchmark leaves the other three at their defaults.
 */
export function deepMerge<T>(base: T, over: DeepPartial<T> | undefined): T {
  if (over === undefined) return structuredClone(base)
  if (!isPlainObject(base) || !isPlainObject(over)) return structuredClone(over) as T
  const out = structuredClone(base) as Record<string, unknown>
  for (const [key, value] of Object.entries(over)) {
    if (value === undefined) continue
    const current = out[key]
    out[key] =
      isPlainObject(current) && isPlainObject(value)
        ? deepMerge(current, value)
        : structuredClone(value)
  }
  return out as T
}

class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

const positive = (v: number, path: string) => {
  if (!Number.isFinite(v) || v < 0) throw new ConfigError(`${path} must be a non-negative number.`)
}

/**
 * Range checks for a fully-resolved config.
 *
 * `Session.updateSettings` keeps its own equivalent checks for the five host-editable
 * knobs: those produce user-facing `GameError` messages that the UI surfaces and the
 * tests pin, whereas this guards scenario overrides written in code.
 */
export function validateConfig(config: GameConfig): GameConfig {
  positive(config.market.penaltyRate, 'market.penaltyRate')
  positive(config.market.openingReferenceFraction, 'market.openingReferenceFraction')
  positive(config.allocation.auctionCapRatio, 'allocation.auctionCapRatio')
  positive(config.allocation.freeCreditRatio, 'allocation.freeCreditRatio')

  // The bots' look-back reference: at least one round, every weight a non-negative number.
  const ref = config.bots.reference
  if (
    !Array.isArray(ref.weights) || ref.weights.length === 0 || ref.weights.length > 10 ||
    ref.weights.some((w) => !Number.isFinite(w) || w < 0)
  ) {
    throw new ConfigError('bots.reference.weights must be 1 to 10 non-negative numbers.')
  }
  if (!Number.isFinite(ref.trend)) throw new ConfigError('bots.reference.trend must be a number.')
  if (ref.missing !== 'renormalize' && ref.missing !== 'opening') {
    throw new ConfigError("bots.reference.missing must be 'renormalize' or 'opening'.")
  }
  const sc = config.screening
  for (const key of ['overNeed', 'resaleMarkup', 'spike', 'keepMultiple'] as const) {
    if (!Number.isFinite(sc[key]) || sc[key] < 1) throw new ConfigError(`screening.${key} must be at least 1.`)
  }
  for (const key of ['minAuctionShare', 'auctionShare', 'heldShare', 'resaleShare', 'sellerShare'] as const) {
    if (!Number.isFinite(sc[key]) || sc[key] < 0 || sc[key] > 1) throw new ConfigError(`screening.${key} must be between 0 and 1.`)
  }
  if (!Number.isInteger(sc.holdRounds) || sc.holdRounds < 1) throw new ConfigError('screening.holdRounds must be a whole number, 1 or more.')
  for (const key of ['fineMultiple', 'yellowExcess', 'redExcess', 'yellowProfit', 'redProfit'] as const) {
    if (!Number.isFinite(sc[key]) || sc[key] < 0) throw new ConfigError(`screening.${key} must be a number, 0 or more.`)
  }
  if (sc.redExcess < sc.yellowExcess) throw new ConfigError('screening.redExcess must be at least screening.yellowExcess.')
  if (sc.redProfit < sc.yellowProfit) throw new ConfigError('screening.redProfit must be at least screening.yellowProfit.')
  const noiseEmission = config.bots.noise.emission
  if (!Number.isFinite(noiseEmission) || noiseEmission <= 0 || noiseEmission > 2000) {
    throw new ConfigError('bots.noise.emission must be in (0, 2000] tonnes.')
  }
  const push = config.bots.compliance.debtPush
  if (!Number.isFinite(push) || push < 0 || push > 10) {
    throw new ConfigError('bots.compliance.debtPush must be between 0 and 10.')
  }
  for (const [key, value] of Object.entries(config.bots.planner)) positive(value, `bots.planner.${key}`)
  // The makers' release: rises above 0 in ascending order, and never more than the whole stock.
  const release = config.bots.marketMaker.release
  if (
    !Array.isArray(release) ||
    release.some((r, i) => !(r.rise > (i ? release[i - 1].rise : 0)) || !(r.share > 0)) ||
    release.reduce((sum, r) => sum + r.share, 0) > 1 + 1e-9
  ) {
    throw new ConfigError('bots.marketMaker.release must have ascending rises and shares that add up to at most 1.')
  }
  // Bot sweeps: 1 to 5 steps (the auction's limit), and a spread that keeps every step positive.
  const sweep = config.bots.sweep
  if (!Number.isInteger(sweep.steps) || sweep.steps < 1 || sweep.steps > 5) {
    throw new ConfigError('bots.sweep.steps must be a whole number from 1 to 5.')
  }
  for (const [type, spread] of Object.entries(sweep.spread)) {
    if (!Number.isFinite(spread) || spread < 0 || spread * (sweep.steps - 1) / 2 >= 1) {
      throw new ConfigError(`bots.sweep.spread.${type} must be ≥ 0 and keep the lowest step above 0.`)
    }
  }
  if (sweep.shape !== 'normal' && sweep.shape !== 'even') {
    throw new ConfigError("bots.sweep.shape must be 'normal' or 'even'.")
  }
  for (const [type, placement] of Object.entries(sweep.placement)) {
    if (placement !== 'centred' && placement !== 'coverFirst') {
      throw new ConfigError(`bots.sweep.placement.${type} must be 'centred' or 'coverFirst'.`)
    }
  }
  for (const [type, bank] of Object.entries(sweep.bank)) {
    if (!Number.isFinite(bank) || bank < 0 || bank > 2) {
      throw new ConfigError(`bots.sweep.bank.${type} must be between 0 and 2.`)
    }
  }
  for (const [type, skew] of Object.entries(sweep.skew)) {
    if (!Number.isFinite(skew) || Math.abs(skew) > 10) {
      throw new ConfigError(`bots.sweep.skew.${type} must be a number from −10 to 10.`)
    }
  }

  const lrf = config.allocation.capReductionFactor
  if (!Number.isFinite(lrf) || lrf <= 0 || lrf > 1) {
    throw new ConfigError('allocation.capReductionFactor must be in (0, 1].')
  }
  // The SCHEDULE was unvalidated: a typo in a factor or a round silently produced a cap that
  // grew, shrank at the wrong time, or applied entries out of order.
  //
  // Factors above 1 ARE allowed here, unlike the scalar above — a schedule's whole point is
  // that the tightening can stop and even reverse late in a long game, once the class has
  // spent its abatement budget and can no longer respond. 1.5 is the sanity bound.
  const schedule = config.allocation.capReductionSchedule
  if (schedule?.length) {
    let previousRound = 0
    for (const step of schedule) {
      if (!Number.isFinite(step.fromRound) || step.fromRound < 1) {
        throw new ConfigError('capReductionSchedule.fromRound must be 1 or greater.')
      }
      if (step.fromRound <= previousRound) {
        throw new ConfigError(
          `capReductionSchedule must ascend by fromRound; ${step.fromRound} follows ${previousRound}.`,
        )
      }
      if (!Number.isFinite(step.factor) || step.factor <= 0 || step.factor > 1.5) {
        throw new ConfigError(
          `capReductionSchedule.factor must be in (0, 1.5]; got ${step.factor}.`,
        )
      }
      previousRound = step.fromRound
    }
  }
  // 0 = unlimited; anything negative is a mistake.
  if (config.session.maxPlayers < 0) throw new ConfigError('session.maxPlayers must be >= 0.')
  if (config.emissions.historyYears < 2) {
    // The generator interpolates across historyYears − 1 gaps.
    throw new ConfigError('emissions.historyYears must be >= 2.')
  }
  positive(config.emissions.volatility, 'emissions.volatility')
  // Bounded well under 1: the magnitude is a one-off step on the class's emission level, and
  // anything near a doubling puts the shortfall past what the abatement budget can answer —
  // at which point the price pins to the fine and the event teaches nothing it was picked
  // for. Negative is rejected outright; a shock that CUTS emissions is the recession event,
  // which is a different window with a different announcement.
  const crisis = config.emissions.energyCrisis.magnitude
  if (!Number.isFinite(crisis) || crisis <= 0 || crisis > 0.5) {
    throw new ConfigError('emissions.energyCrisis.magnitude must be in (0, 0.5].')
  }
  const rateCut = config.emissions.rateCut
  if (!Number.isFinite(rateCut.rounds) || rateCut.rounds < 1 || rateCut.rounds > 20) {
    throw new ConfigError('emissions.rateCut.rounds must be an integer in [1, 20].')
  }
  // The discount is bounded BELOW 1 rather than at it: a factor of 1 would make retrofits
  // free, and free capacity removes the only cost the abatement decision weighs.
  if (
    !Number.isFinite(rateCut.investmentDiscount) ||
    rateCut.investmentDiscount <= 0 ||
    rateCut.investmentDiscount >= 1
  ) {
    throw new ConfigError('emissions.rateCut.investmentDiscount must be in (0, 1).')
  }
  if (
    !Number.isFinite(rateCut.demandIncrease) ||
    rateCut.demandIncrease <= 0 ||
    rateCut.demandIncrease > 0.5
  ) {
    throw new ConfigError('emissions.rateCut.demandIncrease must be in (0, 0.5].')
  }
  // The same bound as the crisis, for the same reason, and per sector as well.
  const nuclear = config.emissions.nuclear
  const shockStep = (x: number) => Number.isFinite(x) && x > 0 && x <= 0.5
  if (!shockStep(nuclear.magnitude)) throw new ConfigError('emissions.nuclear.magnitude must be in (0, 0.5].')
  for (const [industry, m] of Object.entries(nuclear.sectorMagnitude)) {
    if (!INDUSTRY_NAMES.includes(industry as (typeof INDUSTRY_NAMES)[number])) {
      throw new ConfigError(`emissions.nuclear.sectorMagnitude: unknown sector "${industry}".`)
    }
    if (!shockStep(m as number)) throw new ConfigError(`emissions.nuclear.sectorMagnitude.${industry} must be in (0, 0.5].`)
  }
  if (!Number.isInteger(nuclear.leadRounds) || nuclear.leadRounds < 0 || nuclear.leadRounds > 3) {
    throw new ConfigError('emissions.nuclear.leadRounds must be an integer in [0, 3].')
  }
  const freeCut = config.allocation.freeCut
  if (!Number.isFinite(freeCut.factor) || freeCut.factor < 0 || freeCut.factor >= 1) {
    throw new ConfigError('allocation.freeCut.factor must be in [0, 1).')
  }
  if (!Number.isInteger(freeCut.leadRounds) || freeCut.leadRounds < 0 || freeCut.leadRounds > 3) {
    throw new ConfigError('allocation.freeCut.leadRounds must be an integer in [0, 3].')
  }
  const referendum = config.market.referendum
  if (!Number.isFinite(referendum.borrowLimitFrac) || referendum.borrowLimitFrac < 0 || referendum.borrowLimitFrac > 1) {
    throw new ConfigError('market.referendum.borrowLimitFrac must be in [0, 1].')
  }
  for (const key of ['chatSeconds', 'voteSeconds'] as const) {
    const v = referendum[key]
    if (!Number.isFinite(v) || v < 0 || v > 600) throw new ConfigError(`market.referendum.${key} must be in [0, 600].`)
  }
  const { borrowing, abatement } = referendum.ruleWeights
  if (![borrowing, abatement].every((w) => Number.isFinite(w) && w >= 0) || borrowing + abatement <= 0) {
    throw new ConfigError('market.referendum.ruleWeights must be non-negative and not both 0.')
  }
  if (!Number.isFinite(referendum.borrowingSpread) || referendum.borrowingSpread <= 0 || referendum.borrowingSpread > 10) {
    throw new ConfigError('market.referendum.borrowingSpread must be in (0, 10].')
  }
  if (!Number.isFinite(referendum.abatementPivot) || referendum.abatementPivot <= 0 || referendum.abatementPivot >= 1) {
    throw new ConfigError('market.referendum.abatementPivot must be in (0, 1).')
  }

  for (const industry of INDUSTRY_NAMES) {
    positive(config.allocation.benchmark[industry], `allocation.benchmark.${industry}`)
    const { low, high } = config.emissions.industries[industry]
    if (!(high >= low) || low < 0) {
      throw new ConfigError(`emissions.industries.${industry} must satisfy 0 <= low <= high.`)
    }
  }
  const cap = config.abatement.lifetimeCap
  if (!Number.isFinite(cap) || cap < 0 || cap > 1) {
    throw new ConfigError('abatement.lifetimeCap must be in [0, 1].')
  }
  // Zero is rejected rather than treated as "no abatement": a config meaning that says so
  // with `lifetimeCap: 0`, and a stray 0 here would silently freeze every company at its
  // opening level for the whole game.
  const step = config.abatement.perRoundCap
  if (!Number.isFinite(step) || step <= 0 || step > 1) {
    throw new ConfigError('abatement.perRoundCap must be in (0, 1].')
  }
  positive(config.abatement.fixedCostPerTonneBaseline, 'abatement.fixedCostPerTonneBaseline')
  const horizon = config.abatement.investmentHorizon
  if (!Number.isFinite(horizon) || horizon <= 0) {
    throw new ConfigError('abatement.investmentHorizon must be > 0.')
  }

  const reserve = config.allocation.reserve
  if (reserve.triggerTrades < 1) {
    throw new ConfigError('allocation.reserve.triggerTrades must be >= 1.')
  }
  if (reserve.basis !== 'shortfall' && reserve.basis !== 'need') {
    throw new ConfigError("allocation.reserve.basis must be 'shortfall' or 'need'.")
  }
  if (reserve.enabled && reserve.steps.length === 0) {
    throw new ConfigError('allocation.reserve.steps must be non-empty when enabled.')
  }
  // Strictly increasing in BOTH fields: the ladder's whole meaning is that a higher price
  // unlocks strictly more supply at a strictly higher offer.
  let prevPrice = -Infinity
  let prevFrac = 0
  reserve.steps.forEach((step, i) => {
    positive(step.triggerPrice, `allocation.reserve.steps[${i}].triggerPrice`)
    if (step.triggerPrice <= prevPrice) {
      throw new ConfigError(`allocation.reserve.steps[${i}].triggerPrice must ascend.`)
    }
    if (!(step.cumulativeFraction > prevFrac) || step.cumulativeFraction > 1) {
      throw new ConfigError(
        `allocation.reserve.steps[${i}].cumulativeFraction must ascend and stay <= 1.`,
      )
    }
    prevPrice = step.triggerPrice
    prevFrac = step.cumulativeFraction
  })
  const ladder = reserve.openLadder
  if (!Number.isFinite(ladder.fromPrice) || ladder.fromPrice <= 0) {
    throw new ConfigError('allocation.reserve.openLadder.fromPrice must be > 0.')
  }
  // A whole euro at least: the rungs are separate orders, and a step of cents would post
  // hundreds of them for one move of the price.
  if (!Number.isFinite(ladder.step) || ladder.step < 1) {
    throw new ConfigError('allocation.reserve.openLadder.step must be >= 1.')
  }
  if (!Number.isFinite(ladder.fraction) || ladder.fraction < 0 || ladder.fraction > 1) {
    throw new ConfigError('allocation.reserve.openLadder.fraction must be between 0 and 1.')
  }
  if (!Number.isFinite(ladder.increment) || ladder.increment < 0 || ladder.increment > 1) {
    throw new ConfigError('allocation.reserve.openLadder.increment must be between 0 and 1.')
  }

  return config
}

/**
 * Builds a complete config from an optional override.
 *
 * The abatement pass exists because a discriminated union cannot be merged naively:
 * `{ model: 'tiered' }` laid over `{ model: 'linear', params: { a, b } }` would otherwise
 * yield a `tiered` spec still carrying linear params, and those `NaN` costs would flow
 * all the way through settlement into every score.
 */
export function resolveConfig(over?: DeepPartial<GameConfig>): GameConfig {
  const config = deepMerge(DEFAULT_GAME_CONFIG, over)

  for (const industry of INDUSTRY_NAMES) {
    const override = over?.abatement?.sectors?.[industry]
    const base = DEFAULT_GAME_CONFIG.abatement.sectors[industry]
    if (override?.model && override.model !== base.model) {
      // Model changed: params come from the override, or from the new model's own
      // defaults — never inherited from the model being replaced.
      config.abatement.sectors[industry] = parseSpec({
        model: override.model,
        params: override.params ?? ABATEMENT_MODELS[override.model].defaults,
      })
    } else {
      config.abatement.sectors[industry] = parseSpec(config.abatement.sectors[industry])
    }
  }

  // Setting the scalar factor MEANS a flat factor.
  //
  // The shipped config carries a decelerating `capReductionSchedule`, and a schedule wins
  // over the scalar wherever both exist — so without this, a scenario that overrode
  // `capReductionFactor` would silently get the schedule instead and its arm would measure
  // nothing. Five tests caught it; a sweep would not have.
  //
  // A caller that wants both sets both. A caller that sets only the factor is asking for the
  // old, flat behaviour and gets it.
  if (
    over?.allocation?.capReductionFactor !== undefined &&
    over?.allocation?.capReductionSchedule === undefined
  ) {
    config.allocation.capReductionSchedule = []
  }

  return validateConfig(config)
}
