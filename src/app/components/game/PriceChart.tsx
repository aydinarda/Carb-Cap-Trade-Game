import { CandlestickChart, Maximize2 } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import type { PriceBar, PriceChartView } from '@shared/types'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'
import { CHART, cn, PALETTE } from './theme'

const r1 = (n: number) => Math.round(n * 10) / 10

const UP = PALETTE.primary
const DOWN = PALETTE.destructive
const colorOf = ([, , open, , , close]: PriceBar) =>
  close > open ? UP : close < open ? DOWN : PALETTE.mutedForeground

/** "Year 11 · 1:35": when the bar starts, counted from the opening of that round's market. */
function timeOf([year, slot]: PriceBar, barMs: number): string {
  const s = (slot * barMs) / 1000
  return `Year ${year} · ${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`
}

/**
 * The market price as candles: small in its card, and large in a dialog when the card is clicked.
 * Both follow the market live.
 */
export function PriceChart({ chart }: { chart: PriceChartView }) {
  const { bars } = chart
  const [large, setLarge] = useState(false)
  const last = bars.length > 0 ? bars[bars.length - 1][5] : null
  return (
    <>
      <button
        type="button"
        onClick={() => setLarge(true)}
        disabled={last === null}
        aria-label={last === null ? 'Price chart: no trades yet' : `Price chart, last price ${last}. Open it large`}
        className="group w-full rounded-xl border border-border bg-card p-4 flex flex-col gap-2 text-left transition-colors enabled:hover:border-market/50 enabled:cursor-pointer"
      >
        <span className="flex w-full items-center justify-between gap-2 text-xs text-muted-foreground font-mono uppercase tracking-wider">
          <span className="flex items-center gap-2">
            <CandlestickChart size={12} className="text-market" />
            Price chart
          </span>
          {last !== null && <Maximize2 size={12} className="group-hover:text-foreground transition-colors" />}
        </span>
        {last === null ? (
          <span className="w-full py-6 text-center text-xs text-muted-foreground/60 font-mono">no trades yet</span>
        ) : (
          <Candles chart={chart} height={104} />
        )}
      </button>

      <Dialog open={large} onOpenChange={setLarge}>
        <DialogContent className="bg-card sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm font-mono uppercase tracking-wider">
              <CandlestickChart size={14} className="text-market" />
              Price chart
            </DialogTitle>
            <DialogDescription className="text-xs font-mono">
              <Legend barMs={chart.barMs} />
            </DialogDescription>
          </DialogHeader>
          <Candles chart={chart} height={360} detailed />
        </DialogContent>
      </Dialog>
    </>
  )
}

/** The price over all rounds, open on the page: for the end of the game and between rounds. */
export function GamePriceChart({ chart }: { chart: PriceChartView }) {
  if (chart.bars.length === 0) return null
  return (
    <div className="rounded-xl border border-border bg-card/70 p-5">
      <div className="flex items-center gap-2 text-xs text-muted-foreground font-mono uppercase tracking-wider mb-2">
        <CandlestickChart size={12} className="text-market" />
        Market price, all rounds
      </div>
      <div className="mb-3 text-xs font-mono text-muted-foreground">
        <Legend barMs={chart.barMs} />
      </div>
      <Candles chart={chart} height={240} detailed finished />
    </div>
  )
}

function Legend({ barMs }: { barMs: number }) {
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      <span>1 bar = {barMs / 1000} s of trading</span>
      <Key color={UP}>price rose</Key>
      <Key color={DOWN}>price fell</Key>
      <span>thin line: highest and lowest</span>
    </span>
  )
}

function Key({ color, children }: { color: string; children: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className="h-2.5 w-1.5 rounded-[1px]" style={{ background: color }} />
      {children}
    </span>
  )
}

/** Room on the right for the prices, and under the large chart for the rounds. */
const AXIS_W = 44
const AXIS_H = 20
const PAD = 8

/** Round prices to put on the axis, about `count` of them between `lo` and `hi`. */
function ticksFor(lo: number, hi: number, count: number): number[] {
  const rough = (hi - lo) / count
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough)!
  const out: number[] = []
  for (let k = Math.ceil(lo / step); k * step <= hi; k++) out.push(Math.round(k * step * 100) / 100)
  return out
}

/**
 * The candles themselves. `detailed` adds the price grid, the rounds along the bottom and the
 * crosshair (pointer, or the arrow keys once the chart has the focus). The line above it reads out
 * the bar under the crosshair, else the last one.
 */
function Candles({
  chart,
  height,
  detailed = false,
  finished = false,
}: {
  chart: PriceChartView
  height: number
  detailed?: boolean
  /** No more bars are coming, so the ones there are take the whole width. */
  finished?: boolean
}) {
  const { bars, barMs } = chart
  const box = useRef<HTMLDivElement>(null)
  const width = useWidth(box)
  const [at, setAt] = useState<{ i: number; y: number | null } | null>(null)

  const plotW = Math.max(0, width - AXIS_W)
  const plotH = height - (detailed ? AXIS_H : 0)
  // The small chart keeps its bars readable and shows as many of the last ones as fit.
  const fits = Math.max(1, Math.floor(plotW / 9))
  const shown = detailed ? bars : bars.slice(-fits)
  const step = detailed ? Math.min(finished ? 60 : 18, plotW / shown.length) : 9
  const body = Math.max(2, Math.min(finished ? 24 : 12, step - (step > 6 ? 3 : 1)))

  const low = Math.min(...shown.map((b) => b[4]))
  const high = Math.max(...shown.map((b) => b[3]))
  // A price that has not moved yet is drawn through the middle, not blown up into a cliff.
  const margin = high === low ? Math.max(1, high * 0.05) : 0
  const lo = low - margin
  const hi = high + margin
  const x = (i: number) => (i + 0.5) * step
  const y = (p: number) => PAD + ((hi - p) / (hi - lo)) * (plotH - 2 * PAD)

  const last = shown[shown.length - 1][5]

  // The first bar of each round, named where the name has room beside the one before.
  const rounds: { year: number; i: number; named: boolean }[] = []
  let nameEnds = 0
  shown.forEach(([year], i) => {
    if (i > 0 && shown[i - 1][0] === year) return
    const named = i * step >= nameEnds
    if (named) nameEnds = i * step + 28
    rounds.push({ year, i, named })
  })
  const picked = at && at.i < shown.length ? shown[at.i] : null

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const i = Math.floor((e.clientX - r.left) / step)
    const py = e.clientY - r.top
    setAt({ i: Math.min(shown.length - 1, Math.max(0, i)), y: py <= plotH ? py : null })
  }
  const onKey = (e: KeyboardEvent) => {
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0
    if (by === 0) return
    e.preventDefault()
    setAt((old) => ({ i: Math.min(shown.length - 1, Math.max(0, (old?.i ?? shown.length) + by)), y: null }))
  }

  return (
    <>
      {detailed && <Readout bar={picked ?? shown[shown.length - 1]} barMs={barMs} />}
      <div ref={box} className="w-full" style={{ height }}>
        {width > 0 && (
          <svg
            width={width}
            height={height}
            className={cn('block', detailed && 'touch-pan-y rounded outline-none focus-visible:ring-1 focus-visible:ring-market')}
            {...(detailed
              ? {
                  role: 'img',
                  'aria-label': `Market price, ${shown.length} bars, lowest ${low}, highest ${high}, last ${last}`,
                  tabIndex: 0,
                  onPointerMove: onMove,
                  onPointerDown: onMove,
                  onPointerLeave: () => setAt(null),
                  onKeyDown: onKey,
                }
              : { 'aria-hidden': true })}
          >
            {detailed &&
              ticksFor(lo, hi, 7).map((t) => (
                <g key={t}>
                  <line x1={0} x2={plotW} y1={y(t)} y2={y(t)} stroke={CHART.grid} />
                  {Math.abs(y(t) - y(last)) > 14 && <AxisText x={plotW + 6} y={y(t)} text={String(t)} />}
                </g>
              ))}
            {!detailed &&
              high > low &&
              [high, low].map((p) => Math.abs(y(p) - y(last)) > 12 && <AxisText key={p} x={plotW + 6} y={y(p)} text={String(p)} />)}

            {/* Where one round's market ends and the next one's begins. */}
            {rounds.map(({ year, i, named }) => (
              <g key={`round-${year}`}>
                {i > 0 && <line x1={i * step} x2={i * step} y1={0} y2={plotH} stroke={PALETTE.border} />}
                {detailed && named && <AxisText x={i * step + 2} y={plotH + AXIS_H / 2 + 2} text={`Y${year}`} />}
              </g>
            ))}

            {shown.map((b, i) => {
              const [year, slot, open, top, bottom, close] = b
              const color = colorOf(b)
              const upper = y(Math.max(open, close))
              const h = Math.max(2, y(Math.min(open, close)) - upper)
              return (
                <g key={`${year}-${slot}`}>
                  <line x1={x(i)} x2={x(i)} y1={y(top)} y2={y(bottom)} stroke={color} strokeWidth={1.5} />
                  <rect x={x(i) - body / 2} y={open === close ? upper - 1 : upper} width={body} height={h} rx={1} fill={color} />
                </g>
              )
            })}

            {/* The last price, across the chart and as a tag on the axis. */}
            <line x1={0} x2={plotW} y1={y(last)} y2={y(last)} stroke={CHART.reference} strokeDasharray="2 3" />
            <Tag y={y(last)} x={plotW} text={String(last)} fill={PALETTE.market} />

            {picked && (
              <>
                <line x1={x(at!.i)} x2={x(at!.i)} y1={0} y2={plotH} stroke={CHART.axis} strokeDasharray="2 3" />
                {at!.y !== null && (
                  <>
                    <line x1={0} x2={plotW} y1={at!.y} y2={at!.y} stroke={CHART.axis} strokeDasharray="2 3" />
                    <Tag
                      y={at!.y}
                      x={plotW}
                      text={String(r1(hi - ((at!.y - PAD) / (plotH - 2 * PAD)) * (hi - lo)))}
                      fill={PALETTE.foreground}
                    />
                  </>
                )}
              </>
            )}
          </svg>
        )}
      </div>
    </>
  )
}

function AxisText({ x, y, text }: { x: number; y: number; text: string }) {
  return (
    <text x={x} y={y} dominantBaseline="central" fill={CHART.axis} fontSize={11} fontFamily="'DM Mono', monospace">
      {text}
    </text>
  )
}

function Tag({ x, y, text, fill }: { x: number; y: number; text: string; fill: string }) {
  return (
    <g>
      <rect x={x + 1} y={y - 8} width={AXIS_W - 2} height={16} rx={3} fill={fill} />
      <text
        x={x + AXIS_W / 2}
        y={y}
        dominantBaseline="central"
        textAnchor="middle"
        fill={PALETTE.background}
        fontSize={11}
        fontWeight={700}
        fontFamily="'DM Mono', monospace"
      >
        {text}
      </text>
    </g>
  )
}

/** One bar's four prices, in a line of its own so that it never covers the candles. */
function Readout({ bar, barMs }: { bar: PriceBar; barMs: number }) {
  const [, , open, high, low, close] = bar
  return (
    <dl className="mb-2 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs min-h-8 sm:min-h-4">
      <dt className="w-full text-muted-foreground sm:w-auto">{timeOf(bar, barMs)}</dt>
      {(
        [
          ['open', open],
          ['high', high],
          ['low', low],
          ['close', close],
        ] as const
      ).map(([name, price]) => (
        <div key={name} className="flex gap-1.5">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="font-bold text-foreground">{price}</dd>
        </div>
      ))}
    </dl>
  )
}

function useWidth(ref: RefObject<HTMLElement>): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const watch = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    watch.observe(el)
    return () => watch.disconnect()
  }, [ref])
  return width
}
