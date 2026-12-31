import type { InvestigationNotice } from '@shared/types'

/** What the pop-ups have already told this company. */
export interface ToldSoFar {
  year: number | null
  /** 0 = nothing, 1 = under investigation in yellow, 2 = in red. */
  level: number
  penalties: number
}

const levelOf = (notice: InvestigationNotice | null) => (notice?.level === 'red' ? 2 : notice?.level === 'yellow' ? 1 : 0)

/** Where a screen that just opened starts: what the banner already shows is not news. */
export function toldSoFar(notice: InvestigationNotice | null, year: number | null): ToldSoFar {
  return { year, level: levelOf(notice), penalties: notice?.penalties ?? 0 }
}

/**
 * The pop-up this snapshot calls for, if any, noted in `told`. Every penalty gets one. Coming under
 * investigation gets one per colour and round: a company trading around the limit goes in and out of
 * yellow with every fill, and that is news only the first time.
 */
export function newAlert(
  notice: InvestigationNotice | null,
  year: number | null,
  told: ToldSoFar,
): 'penalty' | 'investigation' | null {
  const level = levelOf(notice)
  const penalties = notice?.penalties ?? 0
  if (year !== told.year) {
    told.year = year
    told.level = Math.min(told.level, level)
  }
  if (penalties > told.penalties) {
    told.penalties = penalties
    // Stocking up again after a penalty is news again.
    told.level = level
    return 'penalty'
  }
  if (level > told.level) {
    told.level = level
    return 'investigation'
  }
  return null
}
