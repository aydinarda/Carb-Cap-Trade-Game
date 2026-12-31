import {
  ArrowRight,
  Bot,
  Sprout,
  Eye,
  EyeOff,
  Flag,
  Landmark,
  ScanSearch,
  SkipForward,
  Trophy,
} from 'lucide-react'
import { useState } from 'react'
import type { HostSnapshot, Phase } from '@shared/types'
import { Button } from '../../components/ui/button'
import { Progress } from '../../components/ui/progress'
import {
  ConnectionDot,
  IndustryBadge,
  LeaderboardTable,
  StatCard,
} from '../../components/game/cards'
import { MarketTicker, OrderBook, TradesFeed } from '../../components/game/market'
import { GamePriceChart, PriceChart } from '../../components/game/PriceChart'
import { PlayerHistoryDialog } from './PlayerHistoryDialog'
import { ClassYearChart, IndustryBreakdownChart } from '../../components/game/charts'
import { cn } from '../../components/game/theme'
import { useCountdown } from '../../components/game/useCountdown'
import { useGame } from '../../net/GameContext'
import {
  EnergyCrisisPanel,
  FreeCutPanel,
  NuclearPanel,
  ReferendumHostPanel,
  ModePicker,
  RateCutPanel,
  SettingsPanel,
  SubsidyPanel,
  TechPanel,
} from './HostControls'

/** The single valid next action per phase — keeps the instructor on rails. */
const NEXT_ACTION: Partial<
  Record<Phase, { event: 'host:closeCapStage' | 'host:openTrade' | 'host:closeTrade' | 'host:advanceYear'; label: (year: number) => string }>
> = {
  cap: { event: 'host:closeCapStage', label: () => 'Close cap stage → expected emissions' },
  reveal: { event: 'host:openTrade', label: () => 'Open the market' },
  trade: { event: 'host:closeTrade', label: () => 'Close market → realize & settle' },
  yearSummary: { event: 'host:advanceYear', label: (y) => `Start Year ${y + 1}` },
}

/** While the class reads the auction's result: why nothing is trading yet, and for how long. */
function AuctionResultNotice({ ms }: { ms: number | null }) {
  const left = useCountdown(ms)
  if (left === 0) return null
  return (
    <span className="block text-xs text-accent">
      Auction results on screen, trading starts in {Math.ceil(left / 1000)} s
    </span>
  )
}

export function HostGameScreen({ snap }: { snap: HostSnapshot }) {
  const { hostAction } = useGame()
  const [busy, setBusy] = useState(false)
  const [showPlayers, setShowPlayers] = useState(false)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const agg = snap.classAggregate
  const next = NEXT_ACTION[snap.phase]
  const referendumOpen = snap.referendum !== null && snap.referendum.stage !== 'closed'
  const submittedPct =
    snap.players.length > 0 ? (agg.submittedCount / snap.players.length) * 100 : 0
  const requests = agg.totalRegulatorRequests ?? 0
  const pool = snap.regulatorPool ?? 0

  const run = async (event: NonNullable<typeof next>['event']) => {
    setBusy(true)
    await hostAction(event)
    setBusy(false)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* Control bar */}
      <div className="rounded-xl border border-accent/30 bg-card/80 p-4 flex flex-wrap items-center gap-4 sticky top-3 z-20 backdrop-blur">
        <div className="flex-1 min-w-48">
          {/* Only a cap-stage auction has something to wait on; the free-allocation
              modes have already issued everything, so report the scarcity instead. */}
          {snap.phase === 'cap' && snap.usesAuction && (
            <div>
              <div className="flex justify-between text-xs font-mono text-muted-foreground mb-1.5">
                <span>Bids submitted</span>
                <span className="text-foreground">
                  {agg.submittedCount} / {snap.players.length}
                </span>
              </div>
              <Progress value={submittedPct} className="h-2" />
            </div>
          )}
          {snap.phase === 'cap' && !snap.usesAuction && (
            <span className="text-sm text-muted-foreground font-mono">
              Allocations issued ·{' '}
              <span className="text-foreground font-bold">
                {(agg.totalFreeAllocation ?? 0).toLocaleString()}
              </span>{' '}
              cr against{' '}
              <span className="text-foreground font-bold">
                {(agg.totalExpected ?? 0).toLocaleString()}
              </span>{' '}
              t expected
            </span>
          )}
          {snap.phase === 'trade' && (
            <span className="text-sm text-muted-foreground font-mono">
              Market open · last price{' '}
              <span className="text-foreground font-bold">{snap.market?.lastPrice ?? '—'}</span> ·{' '}
              {snap.market?.volume ?? 0} cr traded
              <AuctionResultNotice key={snap.currentYear} ms={snap.auctionResultMs ?? null} />
            </span>
          )}
          {(snap.phase === 'reveal' || snap.phase === 'yearSummary') && (
            <span className="text-sm text-muted-foreground font-mono">
              {snap.usesAuction && snap.auctionPrice !== null ? (
                <>
                  Auction cleared at{' '}
                  <span className="text-accent font-bold">{snap.auctionPrice}</span> / credit ·{' '}
                </>
              ) : snap.prevMarketPrice !== null ? (
                <>
                  Last settled at{' '}
                  <span className="text-accent font-bold">{snap.prevMarketPrice}</span> / credit ·{' '}
                </>
              ) : null}
              Year {snap.currentYear} · waiting on you to advance
            </span>
          )}
          {snap.phase === 'ended' && (
            <span className="text-sm text-primary font-mono font-bold">
              Game over — final results below
            </span>
          )}
        </div>
        {next && (
          <Button
            onClick={() => void run(next.event)}
            // The server refuses to move on while the class is still talking or voting.
            disabled={busy || referendumOpen}
            title={referendumOpen ? 'Wait for the referendum to close' : undefined}
            className="font-bold"
          >
            {snap.phase === 'yearSummary' ? <SkipForward size={15} /> : <ArrowRight size={15} />}
            {next.label(snap.currentYear)}
          </Button>
        )}
        {snap.phase !== 'ended' && (
          <Button
            variant="outline"
            onClick={() => void hostAction('host:endGame')}
            disabled={referendumOpen}
            className="font-mono text-xs"
          >
            <Flag size={13} /> End game
          </Button>
        )}
      </div>

      {/* Aggregate stats */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatCard
          label="Free allocation (this year)"
          value={agg.totalFreeAllocation ?? 0}
          unit="cr"
          hint={
            // Under a regime that auctions the residual cap the two numbers are one
            // subtraction, and the whole point is that they add up to the cap — so say so
            // here rather than leaving the instructor to add them off the projector.
            snap.usesAuction && (agg.totalFreeAllocation ?? 0) > 0
              ? `+ ${pool.toLocaleString()} auctioned = ${((agg.totalFreeAllocation ?? 0) + pool).toLocaleString()} cap`
              : 'this year, by mode'
          }
        />
        {snap.usesAuction ? (
          <StatCard
            label="Auction demand / supply"
            value={`${requests.toLocaleString()} / ${pool.toLocaleString()}`}
            unit="cr"
            tone={requests > pool ? 'bad' : 'default'}
            hint={requests > pool ? 'oversubscribed — price bites' : 'bids vs supply'}
            icon={<Landmark size={12} />}
          />
        ) : (
          // No primary sale: the interesting number is how far the free allocation
          // falls short of what the class expects to emit — the scarcity it must
          // close by cutting or trading.
          <StatCard
            label="Allocation / expected"
            value={`${(agg.totalFreeAllocation ?? 0).toLocaleString()} / ${(agg.totalExpected ?? 0).toLocaleString()}`}
            unit="cr"
            tone={(agg.totalFreeAllocation ?? 0) < (agg.totalExpected ?? 0) ? 'bad' : 'default'}
            hint={
              (agg.totalFreeAllocation ?? 0) < (agg.totalExpected ?? 0)
                ? 'class is short — must cut or trade'
                : 'class is covered'
            }
            icon={<Landmark size={12} />}
          />
        )}
        {(agg.reservePot > 0 || agg.reserveReleased > 0) && (
          // The cost containment reserve only appears once it has something to give — a
          // year that opened with no shortfall has no pot, and showing an empty one would
          // just be noise on a projector. It also appears with no pot once it has SOLD: the
          // rungs above the fine (`reserve.openLadder`) are outside the pot.
          <StatCard
            label="Price reserve"
            value={
              agg.reservePot > 0
                ? `${agg.reserveReleased.toLocaleString()} / ${agg.reservePot.toLocaleString()}`
                : agg.reserveReleased.toLocaleString()
            }
            unit="cr"
            tone={agg.reserveReleased > 0 ? 'good' : 'default'}
            hint={
              agg.reserveReleased > 0
                ? 'released — the market reached a trigger price'
                : 'held back; releases in steps as the price rises'
            }
            icon={<Landmark size={12} />}
          />
        )}
        <StatCard
          label={agg.totalRealized !== null ? 'Class realized' : 'Class expected'}
          value={agg.totalRealized ?? agg.totalExpected ?? '—'}
          unit={agg.totalRealized !== null || agg.totalExpected !== null ? 'tCO₂' : undefined}
          tone={
            agg.totalRealized !== null && agg.totalFreeAllocation !== null
              ? agg.totalRealized > agg.totalFreeAllocation
                ? 'bad'
                : 'good'
              : 'default'
          }
          hint={agg.totalRealized === null ? 'mean — realized at year end' : undefined}
        />
        <StatCard
          label="Cost this year"
          value={agg.totalCostThisYear ?? '—'}
          tone={agg.totalCostThisYear ? 'bad' : 'default'}
          hint={agg.totalCostThisYear !== null ? 'purchases + penalties' : 'after market close'}
        />
      </div>

      {/* Live market (trade phase) */}
      {snap.phase === 'trade' && snap.market && (
        <>
          <MarketTicker market={snap.market} />
          <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5">
            <div className="rounded-xl border border-border bg-card/70 p-5">
              <div className="text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
                Live order book
              </div>
              <OrderBook market={snap.market} anonymous={false} />
            </div>
            <div className="flex flex-col gap-5 min-w-0">
              {snap.priceChart && <PriceChart chart={snap.priceChart} />}
              <div className="rounded-xl border border-border bg-card/70 p-5">
                <div className="text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
                  Live trades
                </div>
                <div className="max-h-[60vh] overflow-y-auto">
                  <TradesFeed trades={snap.market.trades} anonymous={false} max={40} />
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Year summary / end: leaderboard + between-year controls */}
      {(snap.phase === 'yearSummary' || snap.phase === 'ended') && (
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-5">
          <div className="rounded-xl border border-border bg-card/70 p-5">
            <div className="flex items-center gap-2 text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
              <Trophy size={12} className="text-accent" />
              Leaderboard — points out of 100, highest wins (trading + investment vs your own optimum, size-neutral) · click a row for the breakdown
            </div>
            <LeaderboardTable rows={snap.leaderboard} onRowClick={setHistoryId} />
          </div>
          {snap.phase === 'yearSummary' && (
            <div className="flex flex-col gap-5">
              <div className="rounded-xl border border-accent/30 bg-card/70 p-5">
                <div className="text-xs text-accent font-mono uppercase tracking-wider mb-3">
                  Cap mechanism for Year {snap.currentYear + 1}
                </div>
                <ModePicker capMode={snap.capMode} compact room={snap} />
              </div>
              <div className="rounded-xl border border-border bg-card/70 p-5">
                <div className="text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
                  Game settings
                </div>
                <SettingsPanel config={snap.config} />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Charts */}
      {snap.phase !== 'trade' && snap.priceChart && <GamePriceChart chart={snap.priceChart} />}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        <div className="rounded-xl border border-border bg-card/70 p-5">
          <div className="text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
            Industry breakdown — Year {snap.currentYear}
          </div>
          <IndustryBreakdownChart aggregate={agg} />
        </div>
        <div className="rounded-xl border border-border bg-card/70 p-5">
          <div className="text-xs text-muted-foreground font-mono uppercase tracking-wider mb-3">
            Class emissions vs cap, by year
          </div>
          {agg.yearHistory.length > 0 ? (
            <ClassYearChart aggregate={agg} />
          ) : (
            <p className="text-sm text-muted-foreground font-mono py-16 text-center">
              Appears after the first reveal.
            </p>
          )}
        </div>
      </div>

      {snap.config.screeningEnabled && <ScreeningPanel snap={snap} />}

      {/* Per-player table (off by default: projector-friendly) */}
      <div className="rounded-xl border border-border bg-card/70 p-5">
        <button
          onClick={() => setShowPlayers((v) => !v)}
          className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground font-mono uppercase tracking-wider transition-colors"
        >
          {showPlayers ? <EyeOff size={13} /> : <Eye size={13} />}
          {showPlayers ? 'Hide' : 'Show'} per-company table
        </button>
        {showPlayers && (
          <div className="overflow-x-auto mt-4">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs font-mono uppercase tracking-wider text-muted-foreground text-left">
                  <th className="py-2 pr-3 font-normal">Company</th>
                  <th className="py-2 pr-3 font-normal">Industry</th>
                  <th className="py-2 pr-3 font-normal text-right">Free</th>
                  <th className="py-2 pr-3 font-normal text-right">Auction</th>
                  <th className="py-2 pr-3 font-normal text-right">Banked</th>
                  <th className="py-2 pr-3 font-normal text-right">Traded</th>
                  <th className="py-2 pr-3 font-normal text-right">Held</th>
                  <th className="py-2 pr-3 font-normal text-right">Expected</th>
                  <th className="py-2 pr-3 font-normal text-right">Realized</th>
                  <th className="py-2 pr-3 font-normal text-right">Net</th>
                  <th className="py-2 font-normal text-right">Cost Σ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {snap.players.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2 pr-3 font-mono">
                      <span className="inline-flex items-center gap-2">
                        {p.isBot ? (
                          <Bot size={12} className="text-accent shrink-0" />
                        ) : (
                          <ConnectionDot connected={p.connected} />
                        )}
                        <span className="font-bold">{p.id}</span> {p.name}
                        <a
                          href={`/watch?player=${p.id}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Watch this company's own screen in a new tab (read only)"
                          className="text-muted-foreground hover:text-accent transition-colors"
                        >
                          <Eye size={12} />
                        </a>
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      <IndustryBadge industry={p.industry} size="sm" />
                    </td>
                    <td className="py-2 pr-3 font-mono text-right">
                      {p.freeAllocation?.toLocaleString() ?? '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-right">
                      {p.regulatorGranted?.toLocaleString() ?? '—'}
                    </td>
                    <td
                      className={cn(
                        'py-2 pr-3 font-mono text-right',
                        p.banked !== null && p.banked > 0 && 'text-primary',
                        p.banked !== null && p.banked < 0 && 'text-destructive',
                        (p.banked === null || p.banked === 0) && 'text-muted-foreground',
                      )}
                    >
                      {p.banked
                        ? `${p.banked > 0 ? '+' : ''}${p.banked.toLocaleString()}`
                        : '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-right">
                      {p.traded !== null
                        ? `${p.traded > 0 ? '+' : ''}${p.traded.toLocaleString()}`
                        : '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-right">
                      {p.creditsHeld?.toLocaleString() ?? '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono text-right text-muted-foreground">
                      {p.expectedEmission.toLocaleString()}
                    </td>
                    <td className="py-2 pr-3 font-mono text-right">
                      {p.realized?.toLocaleString() ?? '—'}
                    </td>
                    <td
                      className={cn(
                        'py-2 pr-3 font-mono text-right font-bold',
                        p.netPosition !== null && p.netPosition > 0 && 'text-destructive',
                        p.netPosition !== null && p.netPosition <= 0 && 'text-primary',
                      )}
                    >
                      {p.netPosition !== null
                        ? `${p.netPosition > 0 ? '+' : ''}${p.netPosition.toLocaleString()}`
                        : '—'}
                    </td>
                    <td className="py-2 font-mono text-right text-muted-foreground">
                      {p.score.toLocaleString()}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Event menu
          ───────────
          Everything the instructor can DO TO the market, as opposed to the phase controls
          at the top which move the game along. Kept at the bottom and grouped because
          these are deliberate interventions, not part of the round loop — an instructor
          reaches for one after reading the market, and should not trip over it while
          clicking through the phases.

          Each event gets its own card in this grid. */}
      {snap.phase !== 'ended' && (
        <div className="rounded-xl border border-border bg-card/70 p-5">
          <div className="flex items-center gap-2 text-xs text-muted-foreground font-mono uppercase tracking-wider mb-4">
            <Sprout size={12} className="text-primary" />
            Event menu
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
              <div className="text-xs font-bold text-foreground mb-1">Green subsidy</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                {Math.round(snap.config.subsidyDiscount * 100)}% off retrofits · announced now,
                starts in {snap.config.subsidyLeadRounds} rounds
              </div>
              <SubsidyPanel subsidy={snap.subsidy} currentYear={snap.currentYear} />
            </div>

            <div className="rounded-lg border border-insight/30 bg-insight/5 p-4">
              <div className="text-xs font-bold text-foreground mb-1">Deep decarbonisation</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Lifetime abatement budget up to{' '}
                {Math.round(snap.config.techLifetimeCap * 100)}% ·{' '}
                {snap.config.techLeadRounds === 0
                  ? 'takes effect at once'
                  : `starts in ${snap.config.techLeadRounds} rounds`}
              </div>
              <TechPanel
                unlocks={snap.techUnlocks}
                currentYear={snap.currentYear}
                defaultCap={snap.config.techLifetimeCap}
                leadRounds={snap.config.techLeadRounds}
              />
            </div>

            {/* The only event here with no lead time, and styled as the odd one out on
                purpose — the other two are offers the class gets to plan around, this one
                is done TO them. */}
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
              <div className="text-xs font-bold text-foreground mb-1">Energy crisis</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Emissions +{Math.round(snap.config.energyCrisisMagnitude * 100)}% class-wide ·
                takes effect at once, steps back down when it lifts
              </div>
              <EnergyCrisisPanel
                crisis={snap.energyCrisis}
                currentYear={snap.currentYear}
                magnitude={snap.config.energyCrisisMagnitude}
                landsIn={snap.shockLandsIn}
              />
            </div>

            {/* Dashed border: the house style for "this one is not what it looks like from
                the other side of the room". The class never sees these numbers. */}
            <div className="rounded-lg border border-dashed border-insight/40 bg-insight/5 p-4">
              <div className="flex items-center gap-2 mb-1">
                <div className="text-xs font-bold text-foreground">Interest rate cut</div>
                <span className="text-[9px] font-mono uppercase tracking-wider text-insight border border-insight/40 rounded-full px-1.5">
                  covert
                </span>
              </div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Retrofits −{Math.round(snap.config.rateCutInvestmentDiscount * 100)}% and
                emissions +{Math.round(snap.config.rateCutDemandIncrease * 100)}% for{' '}
                {snap.config.rateCutRounds} rounds · players are told neither
              </div>
              <RateCutPanel
                rateCut={snap.rateCut}
                currentYear={snap.currentYear}
                rounds={snap.config.rateCutRounds}
                investmentDiscount={snap.config.rateCutInvestmentDiscount}
                demandIncrease={snap.config.rateCutDemandIncrease}
                landsIn={snap.shockLandsIn}
              />
            </div>

            {/* Permanent, unlike the crisis beside it — announced ahead, never lifted. */}
            <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4">
              <div className="text-xs font-bold text-foreground mb-1">Nuclear plants close</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Emissions +{Math.round(snap.config.nuclearMagnitude * 100)}% class-wide
                {Object.entries(snap.config.nuclearSectorMagnitude).map(
                  ([industry, m]) => ` · ${industry} +${Math.round((m ?? 0) * 100)}%`,
                )}{' '}
                · permanent
              </div>
              <NuclearPanel closure={snap.nuclearClosure} currentYear={snap.currentYear} config={snap.config} />
            </div>

            <div className="rounded-lg border border-insight/30 bg-insight/5 p-4">
              <div className="text-xs font-bold text-foreground mb-1">Free allocation cut</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Free shares −{Math.round((1 - snap.config.freeCutFactor) * 100)}% · moved to the auction · hybrid only
              </div>
              <FreeCutPanel
                cut={snap.freeAllocationCut}
                currentYear={snap.currentYear}
                capMode={snap.capMode}
                config={snap.config}
              />
            </div>

            {/* Not an event but a vote: the class decides. Spans the row — it carries a chat. */}
            <div className="rounded-lg border border-accent/40 bg-accent/5 p-4 lg:col-span-2">
              <div className="text-xs font-bold text-foreground mb-1">Borrowing referendum</div>
              <div className="text-[11px] font-mono text-muted-foreground mb-3">
                Cap borrowing at {Math.round(snap.config.referendumBorrowLimitFrac * 1000) / 10}% of planned
                emission · {snap.config.referendumChatSeconds}s discussion, {snap.config.referendumVoteSeconds}s vote
              </div>
              <ReferendumHostPanel snap={snap} />
            </div>
          </div>
        </div>
      )}

      <PlayerHistoryDialog snap={snap} playerId={historyId} onClose={() => setHistoryId(null)} />
    </div>
  )
}

const SCREEN_COLOR = {
  red: { label: 'RED', badge: 'border-destructive/60 bg-destructive/15 text-destructive', row: 'border-l-2 border-l-destructive pl-3' },
  yellow: { label: 'YELLOW', badge: 'border-accent/60 bg-accent/15 text-accent', row: 'border-l-2 border-l-accent pl-3' },
  none: { label: 'OK', badge: 'border-border text-muted-foreground', row: '' },
} as const

const euro = (v: number) => `€${Math.round(v).toLocaleString()}`

/**
 * The regulator's screening table (host only): every emitter, coloured by the stock ledger —
 * red = should be penalised, yellow = watch, no colour = no issue. A company once listed stays
 * listed with its log. Penalize works in any phase and after the fact: it returns the extra profit
 * made selling stock bought above the company's need plus the fine on it, and while the market is
 * open also takes back what it holds above the cap. Clear waives the open profit.
 */
function ScreeningPanel({ snap }: { snap: HostSnapshot }) {
  const { hostAction } = useGame()
  const [busy, setBusy] = useState<string | null>(null)
  const act = async (event: 'host:screeningPenalize' | 'host:screeningClear', playerId: string) => {
    setBusy(playerId)
    await hostAction(event, { playerId })
    setBusy(null)
  }
  const rows = snap.screening
  const flagged = rows.filter((r) => r.color !== 'none' || r.listed)
  const quiet = rows.filter((r) => r.color === 'none' && !r.listed)
  const reds = rows.filter((r) => r.color === 'red').length
  const yellows = rows.filter((r) => r.color === 'yellow').length
  const listed = rows.filter((r) => r.listed).length
  return (
    <div className="rounded-xl border border-accent/30 bg-card/70 p-5">
      <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-muted-foreground mb-1">
        <ScanSearch size={13} className="text-accent" />
        Market screening · {reds} red · {yellows} yellow · {listed} listed
      </div>
      <p className="text-[11px] text-muted-foreground font-mono mb-3">
        Red = should be penalised · yellow = watch. Measured on stock each company bought above its need and the extra
        profit it made selling it. Penalize returns that profit plus the fine on it, in any phase; while the market is
        open it also takes back holdings above the cap. Market makers and speculators are exempt. A company in yellow or
        red is told it is under investigation (Clear ends that), and a penalized one what was taken.
      </p>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground font-mono">Screening is off, or the game has not started.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {flagged.length > 0 && (
            <div className="flex flex-col divide-y divide-border">
              {flagged.map((r) => {
                const c = SCREEN_COLOR[r.color]
                const canPenalize = r.charge > 0 || r.takeable > 0
                const label = [r.charge > 0 ? euro(r.charge) : '', r.takeable > 0 ? `${r.takeable.toLocaleString()} t` : '']
                  .filter(Boolean)
                  .join(' + ')
                return (
                  <div key={r.id} className={cn('py-3 flex flex-wrap items-start justify-between gap-3', c.row)}>
                    <div className="flex flex-col gap-1 min-w-0">
                      <span className="text-sm font-mono flex flex-wrap items-center gap-2">
                        <span className={cn('rounded border px-1.5 py-0.5 text-[10px] font-bold tracking-wider', c.badge)}>{c.label}</span>
                        <span>
                          <span className="font-bold">{r.id}</span> {r.name}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          · {r.kind}
                          {r.listed && ` · listed since Y${r.listedYear}`}
                          {r.status && ` · ${r.status === 'watch' ? 'watching' : r.status}`}
                          {r.flaggedRounds > 0 && ` · cornering flags ${r.flaggedRounds}×`}
                        </span>
                      </span>
                      <span className="text-xs font-mono text-muted-foreground">
                        holds {r.held.toLocaleString()} t / planned {r.planned.toLocaleString()} t · stock bought above need{' '}
                        {r.excess.toLocaleString()} t ({r.excessRatio}×{r.avgCost !== null ? `, avg ${euro(r.avgCost)}/t` : ''}) · open
                        extra profit {euro(r.openProfit)} ({euro(r.profitPerTonne)}/t baseline)
                        {(r.charged > 0 || r.penalized > 0) &&
                          ` · charged so far ${euro(r.charged)}${r.penalized > 0 ? `, ${r.penalized.toLocaleString()} t taken back` : ''}`}
                      </span>
                      {r.reasons.length > 0 && (
                        <ul className="list-disc pl-5 text-xs text-muted-foreground">
                          {r.reasons.map((reason) => (
                            <li key={reason}>{reason}</li>
                          ))}
                        </ul>
                      )}
                      {r.log.length > 0 && (
                        <details className="text-[11px] font-mono text-muted-foreground">
                          <summary className="cursor-pointer select-none">log (latest {r.log.length})</summary>
                          <ul className="mt-1 flex flex-col gap-0.5">
                            {r.log.map((line, i) => (
                              <li key={`${line.year}-${i}`}>
                                Y{line.year} · {SCREEN_COLOR[line.color].label.toLowerCase()} · {line.reasons.join('; ') || '—'}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy === r.id || !canPenalize}
                        title={
                          canPenalize
                            ? `Collect ${r.charge > 0 ? `${euro(r.charge)} (extra profit + fine)` : 'no profit'}${r.takeable > 0 ? ` and take back ${r.takeable.toLocaleString()} t` : ''}`
                            : snap.phase === 'trade'
                              ? 'Nothing to collect now: no open extra profit and nothing held above the cap'
                              : 'No open extra profit; credits above the cap can only be taken back while the market is open'
                        }
                        onClick={() => void act('host:screeningPenalize', r.id)}
                        className="font-mono text-xs border-destructive/50 text-destructive hover:bg-destructive/10"
                      >
                        Penalize{label ? ` · ${label}` : ''}
                      </Button>
                      {r.listed && r.status !== 'cleared' && (
                        <Button size="sm" variant="ghost" disabled={busy === r.id} onClick={() => void act('host:screeningClear', r.id)} className="font-mono text-xs">
                          Clear
                        </Button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {quiet.length > 0 && (
            <div>
              <div className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground mb-1">No issue · {quiet.length}</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-0.5">
                {quiet.map((r) => (
                  <span key={r.id} className="text-[11px] font-mono text-muted-foreground truncate">
                    <span className="text-foreground">{r.id}</span> {r.name} · {r.held.toLocaleString()} / {r.planned.toLocaleString()} t
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
