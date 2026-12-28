import { Gavel } from 'lucide-react'
import { splitAward, type AuctionStepResult } from '@shared/engine/auction'
import type { PlayerSnapshot } from '@shared/types'
import { StatCard } from '../../components/game/cards'
import { FillBar } from '../../components/game/FillBar'

const r1 = (n: number) => Math.round(n * 10) / 10

/**
 * What this company asked for at the auction and what it got, one bar per step of its bid, on
 * screen for a few seconds before the market opens. The same bars as the "Your orders" panel: the
 * auction is the first order of the year.
 *
 * `left` / `total` (ms) run the countdown; without them (the training) it stays until dismissed.
 */
export function AuctionResultScreen({
  snap,
  left,
  total,
}: {
  snap: PlayerSnapshot
  left?: number
  total?: number
}) {
  const clearing = snap.auctionPrice ?? 0
  const award = snap.you.auctionAward ?? 0
  const steps = snap.you.auctionBid ? splitAward(snap.you.auctionBid, award) : []
  const asked = r1(steps.reduce((s, x) => s + x.qty, 0))
  const need = r1(snap.you.plannedEmission - (snap.you.creditsHeld ?? 0))

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
      <section className="rounded-xl border border-accent/40 bg-card p-5 flex flex-col gap-5">
        <header className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-sm text-foreground font-mono uppercase tracking-wider">
            <Gavel size={15} className="text-accent" />
            Auction result — Year {snap.currentYear}
          </h2>
          {left !== undefined && (
            <span className="text-xs font-mono text-muted-foreground" aria-live="off">
              market opens in <strong className="text-foreground">{Math.ceil(left / 1000)} s</strong>
            </span>
          )}
        </header>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <StatCard
            label="Clearing price"
            value={clearing > 0 ? clearing : '—'}
            tone="accent"
            hint={clearing > 0 ? 'every winner pays this' : 'no bid was accepted'}
          />
          <StatCard
            label="You won"
            value={award}
            unit="cr"
            tone={award > 0 ? 'good' : 'default'}
            hint={steps.length > 0 ? `of the ${asked.toLocaleString()} cr you bid for` : 'you did not bid'}
          />
          <StatCard
            label="You pay"
            value={r1(award * clearing)}
            hint={award > 0 ? `${award.toLocaleString()} × ${clearing}` : 'nothing'}
          />
        </div>

        {steps.length > 0 && (
          <ul data-tour="auction-bars" className="flex flex-col gap-4">
            {steps.map((step) => (
              <StepBar key={step.price} step={step} clearing={clearing} />
            ))}
          </ul>
        )}

        <p className="text-sm text-foreground">
          {need > 0 ? (
            <>
              You still need <strong className="font-mono">{need.toLocaleString()} t</strong>: buy it in the
              market.
            </>
          ) : (
            <>You are covered. You can sell what you do not need in the market.</>
          )}
        </p>

        {left !== undefined && total !== undefined && total > 0 && (
          <div className="h-1 w-full overflow-hidden rounded bg-surface-alt" aria-hidden="true">
            <div
              className="h-full bg-accent transition-[width] duration-200 ease-linear"
              style={{ width: `${Math.min(100, (left / total) * 100)}%` }}
            />
          </div>
        )}
      </section>
    </div>
  )
}

function StepBar({ step, clearing }: { step: AuctionStepResult; clearing: number }) {
  const lost = r1(step.qty - step.won)
  const why = lost > 0 ? (step.price < clearing ? `below ${clearing}` : 'the supply ran out') : null
  return (
    <li className="flex flex-col gap-1.5 font-mono text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-foreground">
          {step.qty.toLocaleString()} <span className="text-muted-foreground">cr at up to</span> {step.price}
        </span>
        <span className="text-muted-foreground">
          <span className="text-foreground">{step.won.toLocaleString()} won</span>
          {lost > 0 && ` · ${lost.toLocaleString()} not won (${why})`}
        </span>
      </div>
      <FillBar side="buy" qty={step.qty} filled={step.won} rest="not won" />
    </li>
  )
}
