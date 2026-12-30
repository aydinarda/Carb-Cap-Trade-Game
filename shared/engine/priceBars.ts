import type { PriceBar } from '../types'

/** How much trading one bar of the price chart covers. */
export const PRICE_BAR_MS = 3000
/** Bars kept for the chart, across rounds: three 45 s markets. They go out with every snapshot. */
export const MAX_PRICE_BARS = 45

/**
 * Adds one trade's price to the chart's bars, in place.
 *
 * `slot` counts bars since the market opened. A slot nothing traded in gets no bar. Within a round
 * a bar starts at the price the one before it ended on, so with one trade every few seconds (a
 * small class) it still shows which way the price went; the first bar of a round starts at its
 * own first trade.
 */
export function addPrice(bars: PriceBar[], year: number, slot: number, price: number) {
  const last = bars[bars.length - 1]
  if (last && last[0] === year && last[1] >= slot) {
    last[3] = Math.max(last[3], price)
    last[4] = Math.min(last[4], price)
    last[5] = price
    return
  }
  const open = last && last[0] === year ? last[5] : price
  bars.push([year, slot, open, Math.max(open, price), Math.min(open, price), price])
  if (bars.length > MAX_PRICE_BARS) bars.shift()
}
