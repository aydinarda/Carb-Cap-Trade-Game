import { describe, expect, it } from 'vitest'
import type { PriceBar } from '../../types'
import { addPrice, MAX_PRICE_BARS } from '../priceBars'

describe('the price chart bars', () => {
  it('keeps the first, highest, lowest and last price of each stretch', () => {
    const bars: PriceBar[] = []
    for (const p of [25, 28, 24, 26]) addPrice(bars, 11, 0, p)
    expect(bars).toEqual([[11, 0, 25, 28, 24, 26]])
  })

  it('starts a bar at the last price of the one before, and skips stretches without a trade', () => {
    const bars: PriceBar[] = []
    addPrice(bars, 11, 0, 25)
    addPrice(bars, 11, 4, 27)
    addPrice(bars, 11, 5, 22)
    expect(bars).toEqual([
      [11, 0, 25, 25, 25, 25],
      [11, 4, 25, 27, 25, 27],
      [11, 5, 27, 27, 22, 22],
    ])
  })

  it('starts a new round at its own first trade', () => {
    const bars: PriceBar[] = []
    addPrice(bars, 11, 9, 40)
    addPrice(bars, 12, 0, 30)
    expect(bars[1]).toEqual([12, 0, 30, 30, 30, 30])
  })

  it('keeps only the last bars', () => {
    const bars: PriceBar[] = []
    for (let slot = 0; slot < MAX_PRICE_BARS + 15; slot++) addPrice(bars, 11, slot, 20 + (slot % 7))
    expect(bars).toHaveLength(MAX_PRICE_BARS)
    expect(bars[0][1]).toBe(15)
  })
})
