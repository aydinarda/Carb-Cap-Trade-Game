import type { PriceBar, PriceChartView } from '../types'

/** How much trading one bar of the price chart covers while the market is open. */
export const PRICE_BAR_MS = 3000
/** Bars shown while trading, across rounds: three 45 s markets. They go out with every snapshot. */
export const LIVE_BARS = 45
/** The most bars the whole game is drawn with; a longer game gets longer bars. */
export const GAME_BARS = 90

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
}

/** What the chart shows while the market is open: the last few minutes of trading. */
export function liveChart(bars: PriceBar[]): PriceChartView {
  return { barMs: PRICE_BAR_MS, bars: bars.slice(-LIVE_BARS) }
}

/** The whole game in one chart: neighbouring bars of a round are joined until it fits. */
export function gameChart(bars: PriceBar[]): PriceChartView {
  let joined = bars
  let by = 1
  // One bar a round is as far as joining goes, however many rounds there were.
  while (joined.length > GAME_BARS && joined.some(([, slot]) => slot > 0)) {
    by += 1
    joined = join(bars, by)
  }
  return { barMs: PRICE_BAR_MS * by, bars: joined }
}

/** Bars `by` times as long: first price of the first, last of the last, the extremes of all. */
function join(bars: PriceBar[], by: number): PriceBar[] {
  const out: PriceBar[] = []
  for (const [year, slot, open, high, low, close] of bars) {
    const at = Math.floor(slot / by)
    const last = out[out.length - 1]
    if (last && last[0] === year && last[1] === at) {
      last[3] = Math.max(last[3], high)
      last[4] = Math.min(last[4], low)
      last[5] = close
    } else {
      out.push([year, at, open, high, low, close])
    }
  }
  return out
}
