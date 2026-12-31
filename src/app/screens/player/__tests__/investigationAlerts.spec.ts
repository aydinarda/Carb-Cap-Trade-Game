import { describe, expect, it } from 'vitest'
import type { InvestigationNotice } from '@shared/types'
import { newAlert, toldSoFar } from '../investigationAlerts'

const notice = (level: InvestigationNotice['level'], penalties = 0): InvestigationNotice => ({
  level, held: 300, need: 100, limit: 1.3, over: 170, stockpiling: level !== null, profit: 0, charge: 0, fineMultiple: 3,
  reasons: [], penalties, takenTotal: 170 * penalties, chargedTotal: 0,
  latest: penalties ? { qty: 170, price: 30, profit: 0, charged: 0 } : null,
})

describe('newAlert: pop-ups about the authority', () => {
  it('once when the company comes under investigation, again when it turns red', () => {
    const told = toldSoFar(null, 11)
    expect(newAlert(null, 11, told)).toBeNull()
    expect(newAlert(notice('yellow'), 11, told)).toBe('investigation')
    expect(newAlert(notice('yellow'), 11, told)).toBeNull()
    expect(newAlert(notice('red'), 11, told)).toBe('investigation')
    expect(newAlert(notice('red'), 11, told)).toBeNull()
  })

  it('trading around the limit does not repeat it within a round; the next round does', () => {
    const told = toldSoFar(null, 11)
    newAlert(notice('yellow'), 11, told)
    expect(newAlert(null, 11, told)).toBeNull()
    expect(newAlert(notice('yellow'), 11, told)).toBeNull()
    expect(newAlert(null, 12, told)).toBeNull()
    expect(newAlert(notice('yellow'), 12, told)).toBe('investigation')
  })

  it('every penalty, also when it takes the company off the list, and stocking up again after it', () => {
    const told = toldSoFar(notice('red'), 11)
    expect(newAlert(notice(null, 1), 11, told)).toBe('penalty')
    expect(newAlert(notice(null, 1), 11, told)).toBeNull()
    expect(newAlert(notice('yellow', 1), 11, told)).toBe('investigation')
    expect(newAlert(notice('yellow', 2), 11, told)).toBe('penalty')
  })

  it('says nothing about what the banner already shows when the screen opens', () => {
    const told = toldSoFar(notice('red', 2), 11)
    expect(newAlert(notice('red', 2), 11, told)).toBeNull()
  })
})
