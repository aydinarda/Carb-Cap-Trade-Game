import { describe, expect, it } from 'vitest'
import type { PriceBar } from '../../types'
import { addPrice, GAME_BARS, gameChart, LIVE_BARS, liveChart, PRICE_BAR_MS } from '../priceBars'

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

  it('shows the last bars while trading', () => {
    const bars: PriceBar[] = []
    for (let slot = 0; slot < LIVE_BARS + 15; slot++) addPrice(bars, 11, slot, 20 + (slot % 7))
    const live = liveChart(bars)
    expect(live.bars).toHaveLength(LIVE_BARS)
    expect(live.bars[0][1]).toBe(15)
  })

  it('leaves a short game as it is', () => {
    const bars: PriceBar[] = [[11, 0, 25, 28, 24, 26]]
    expect(gameChart(bars)).toEqual({ barMs: PRICE_BAR_MS, bars })
  })

  it('joins the bars of a long game without losing a first, last or extreme price', () => {
    const bars: PriceBar[] = []
    for (let year = 11; year < 16; year++) {
      for (let slot = 0; slot < 60; slot++) addPrice(bars, year, slot, 20 + ((slot * 7 + year) % 13))
    }
    const before = JSON.stringify(bars)
    const game = gameChart(bars)
    expect(game.bars.length).toBeLessThanOrEqual(GAME_BARS)
    expect(game.barMs).toBe(4 * PRICE_BAR_MS)
    for (let year = 11; year < 16; year++) {
      const fine = bars.filter((b) => b[0] === year)
      const long = game.bars.filter((b) => b[0] === year)
      expect(long[0][2]).toBe(fine[0][2])
      expect(long.at(-1)![5]).toBe(fine.at(-1)![5])
      expect(Math.max(...long.map((b) => b[3]))).toBe(Math.max(...fine.map((b) => b[3])))
      expect(Math.min(...long.map((b) => b[4]))).toBe(Math.min(...fine.map((b) => b[4])))
    }
    expect(JSON.stringify(bars)).toBe(before)
  })

  it('ends at one bar a round when there are more rounds than bars', () => {
    const bars: PriceBar[] = []
    for (let year = 0; year < GAME_BARS + 10; year++) for (let slot = 0; slot < 3; slot++) addPrice(bars, year, slot, 25)
    const game = gameChart(bars)
    expect(game.bars).toHaveLength(GAME_BARS + 10)
    expect(game.barMs).toBe(3 * PRICE_BAR_MS)
  })
})
