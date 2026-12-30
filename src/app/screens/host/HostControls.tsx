import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import type { Industry } from '@shared/constants'
import type {
  CapMode,
  EnergyCrisis,
  FreeAllocationCut,
  HostConfigView,
  HostSnapshot,
  NuclearClosure,
  RateCut,
  RlModelInfo,
  SubsidyWindow,
  TechUnlock,
} from '@shared/types'
import { Button } from '../../components/ui/button'
import { Input } from '../../components/ui/input'
import { ChatInput, ChatLog, proposalText, ResultLine, stageLabel, StageClock } from '../../components/game/referendum'
import { cn, MODE_LABELS } from '../../components/game/theme'
import { useGame } from '../../net/GameContext'

/** What the mode picker needs to know about the room's RL agents. */
type PickerRoom = Pick<HostSnapshot, 'phase' | 'players' | 'rlModels'>

const agentCount = (n: number) => `${n} RL agent${n === 1 ? '' : 's'}`

/** Whether a model plays rounds held under `capMode`: its own mode, or any for an all-modes one. */
export const agentPlays = (model: RlModelInfo | undefined, capMode: CapMode | null) =>
  model !== undefined && (model.mode === 'multi' || model.mode === capMode)

/**
 * What switching to `target` would do to the room's RL agents, or null when nothing. The same rule
 * as `RlAgentManager.reconcile` on the server: the lobby removes agents trained for another mode;
 * between years the company stays but needs a model trained for the new mode, or it sits out.
 */
function agentSwitchNotice(room: PickerRoom | undefined, target: CapMode): string | null {
  const agents = room?.players.filter((p) => p.agentModel) ?? []
  if (!room || agents.length === 0) return null
  // A server a version behind sends no model list.
  const models = room.rlModels ?? []
  if (room.phase === 'lobby') {
    const removed = agents.filter((p) => !agentPlays(models.find((m) => m.id === p.agentModel), target)).length
    return removed > 0 ? `removes ${agentCount(removed)}` : null
  }
  if (models.some((m) => m.mode === target && m.error === null)) return null
  // An all-modes agent keeps playing; the others have no model to hand over to.
  const idle = agents.filter((p) => !agentPlays(models.find((m) => m.id === p.agentModel), target)).length
  return idle > 0 ? `${agentCount(idle)} ${idle === 1 ? 'sits' : 'sit'} out: no model for this mode` : null
}

/** Agents already sitting out the selected mode, because no model was found for it. */
function idleAgentsNotice(room: PickerRoom | undefined, capMode: CapMode | null): string | null {
  const models = room?.rlModels ?? []
  if (!room || room.phase === 'lobby' || capMode === null || models.length === 0) return null
  const idle = room.players.filter(
    (p) => p.agentModel && !agentPlays(models.find((m) => m.id === p.agentModel), capMode),
  ).length
  return idle > 0
    ? `${agentCount(idle)} ${idle === 1 ? 'is' : 'are'} sitting out: no model trained for ${MODE_LABELS[capMode].label}.`
    : null
}

/** Cap-mechanism picker — usable in the lobby and between years (yearSummary). */
export function ModePicker({
  capMode,
  compact,
  room,
}: {
  capMode: CapMode | null
  compact?: boolean
  /** Pass the host snapshot so each mode can say what switching does to the RL agents. */
  room?: PickerRoom
}) {
  const { hostAction } = useGame()
  const mode = capMode ? MODE_LABELS[capMode] : null
  const idle = idleAgentsNotice(room, capMode)
  return (
    <div>
      <div className="flex flex-col gap-2">
        {(Object.keys(MODE_LABELS) as CapMode[]).map((m) => {
          const notice = capMode === m ? null : agentSwitchNotice(room, m)
          return (
            <button
              key={m}
              onClick={() => void hostAction('host:setCapMode', { mode: m })}
              className={cn(
                'text-left rounded-lg border px-3 py-2 text-sm transition-colors',
                capMode === m
                  ? 'border-primary/60 bg-primary/10 text-foreground'
                  : 'border-border text-muted-foreground hover:border-primary/30',
              )}
            >
              <span className="font-bold">{MODE_LABELS[m].label}</span>
              {!MODE_LABELS[m].implemented && (
                <span className="ml-2 text-[10px] font-mono uppercase text-accent">pending</span>
              )}
              {notice && (
                <span className="block text-[10px] font-mono text-destructive mt-0.5">{notice}</span>
              )}
            </button>
          )
        })}
      </div>
      {idle && <p className="text-[11px] font-mono text-destructive mt-2">{idle}</p>}
      {mode && !compact && <p className="text-xs text-muted-foreground mt-3">{mode.desc}</p>}
    </div>
  )
}

/** Credit price + penalty rate + per-industry benchmarks — editable in the lobby and between years. */
export function SettingsPanel({ config }: { config: HostConfigView }) {
  const { hostAction } = useGame()
  const [penalty, setPenalty] = useState(String(config.penaltyRate))
  const [openingRef, setOpeningRef] = useState(String(config.openingReferenceFraction))
  const [freeCredit, setFreeCredit] = useState(String(config.freeCreditRatio))
  const [benchmark, setBenchmark] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(config.benchmark).map(([k, v]) => [k, String(v)])),
  )
  const [hybridShare, setHybridShare] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(config.hybridFreeShare).map(([k, v]) => [k, String(v)])),
  )
  const [auctionCapRatio, setAuctionCapRatio] = useState(String(config.auctionCapRatio))
  const [capReduction, setCapReduction] = useState(String(config.capReductionFactor))
  const [abateCap, setAbateCap] = useState(String(config.abatementLifetimeCap))
  const [abateFee, setAbateFee] = useState(String(config.abatementFixedCost))
  // Empty = no limit.
  const limitText = (v: number | null) => (v === null ? '' : String(v))
  const [borrowLimit, setBorrowLimit] = useState(limitText(config.borrowLimitFrac))
  const [busy, setBusy] = useState(false)

  // Compared by value, not identity: `config.benchmark` arrives over the wire, so JSON.parse
  // hands us a fresh object on every snapshot. As an effect dependency that re-ran this
  // resync several times a second and wiped whatever the instructor was mid-way through
  // typing. The scalars above are primitives and compare fine as they are.
  const benchmarkKey = JSON.stringify(config.benchmark)
  const hybridShareKey = JSON.stringify(config.hybridFreeShare)
  useEffect(() => {
    setPenalty(String(config.penaltyRate))
    setOpeningRef(String(config.openingReferenceFraction))
    setFreeCredit(String(config.freeCreditRatio))
    setAuctionCapRatio(String(config.auctionCapRatio))
    setCapReduction(String(config.capReductionFactor))
    setAbateCap(String(config.abatementLifetimeCap))
    setAbateFee(String(config.abatementFixedCost))
    setBorrowLimit(limitText(config.borrowLimitFrac))
    setBenchmark(Object.fromEntries(Object.entries(config.benchmark).map(([k, v]) => [k, String(v)])))
    setHybridShare(
      Object.fromEntries(Object.entries(config.hybridFreeShare).map(([k, v]) => [k, String(v)])),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    config.penaltyRate,
    config.openingReferenceFraction,
    config.freeCreditRatio,
    config.auctionCapRatio,
    config.capReductionFactor,
    config.abatementLifetimeCap,
    config.abatementFixedCost,
    config.borrowLimitFrac,
    benchmarkKey,
    hybridShareKey,
  ])

  const save = async () => {
    setBusy(true)
    const ok = await hostAction('host:updateSettings', {
      penaltyRate: Number(penalty),
      openingReferenceFraction: Number(openingRef),
      freeCreditRatio: Number(freeCredit),
      auctionCapRatio: Number(auctionCapRatio),
      capReductionFactor: Number(capReduction),
      abatementLifetimeCap: Number(abateCap),
      abatementFixedCost: Number(abateFee),
      borrowLimitFrac: borrowLimit.trim() === '' ? null : Number(borrowLimit),
      benchmark: Object.fromEntries(
        Object.entries(benchmark).map(([k, v]) => [k, Number(v)]),
      ),
      hybridFreeShare: Object.fromEntries(
        Object.entries(hybridShare).map(([k, v]) => [k, Number(v)]),
      ),
    })
    setBusy(false)
    if (ok) toast.success('Settings updated')
  }

  const field = (
    label: string,
    value: string,
    setValue: (v: string) => void,
    hint: string,
  ) => (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-xs text-foreground">{label}</div>
        <div className="text-[10px] text-muted-foreground font-mono">{hint}</div>
      </div>
      <Input
        type="number"
        min={0}
        step="0.1"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="w-20 font-mono text-right shrink-0"
      />
    </div>
  )

  return (
    <div className="flex flex-col gap-3">
      {field('Penalty rate', penalty, setPenalty, 'cost per tCO₂ uncovered — market price ceiling')}
      {/* The strongest lever on where year one OPENS, and the only setting here that names
          a price rather than a quantity. Shown with the euro figure worked out, because a
          bare "0.25" tells an instructor nothing about what the class will see. */}
      {field(
        'Opening price',
        openingRef,
        setOpeningRef,
        `× penalty — year 1 starts near €${Math.round(Number(openingRef) * config.penaltyRate) || 0} before anything trades`,
      )}
      {field('Free credit ratio', freeCredit, setFreeCredit, '× baseline (grandfathering; ≤1 = scarcer)')}
      {field('Auction supply ratio', auctionCapRatio, setAuctionCapRatio, '× baseline (auctioning; ≤1 = scarcer)')}
      {field('Cap reduction / year', capReduction, setCapReduction, `auction supply, benchmark${config.applyLRFToGrandfathering ? ' AND free credits' : ''} × this each year (${Math.round((1 - Number(capReduction)) * 100)}%/yr tighter)`)}
      {/* Grandfathering used to be exempt from the reduction above, which made that setting
          do nothing at all in that mode. Surfaced so the exemption is a visible choice. */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-foreground">Reduce free credits too</div>
          <div className="text-[10px] text-muted-foreground font-mono">
            apply the yearly cap reduction to grandfathering as well
          </div>
        </div>
        <button
          onClick={() =>
            void hostAction('host:updateSettings', {
              applyLRFToGrandfathering: !config.applyLRFToGrandfathering,
            })
          }
          className={cn(
            'shrink-0 text-[10px] font-mono uppercase tracking-wider border rounded-full px-3 py-1 transition-colors',
            config.applyLRFToGrandfathering
              ? 'text-primary border-primary/40 bg-primary/10'
              : 'text-muted-foreground border-border',
          )}
        >
          {config.applyLRFToGrandfathering ? 'on' : 'off'}
        </button>
      </div>
      {field('Abatement budget', abateCap, setAbateCap, 'most a company may EVER cut, as a fraction — a lifetime budget, not per year')}
      {/* Lowering the budget binds future installs only; nothing already built is undone. */}
      {field('Retrofit fee', abateFee, setAbateFee, '€ per t of baseline, charged AGAIN on every install step')}
      {/* Applies immediately — the pot is sized at year open either way, so a class can play
          the same year with and without the ceiling and compare. */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-foreground">Price reserve</div>
          <div className="text-[10px] text-muted-foreground font-mono">
            releases up to 25% of the year's shortfall in steps from €
            {config.reserveSteps[0]?.triggerPrice ?? '—'}; off stops these steps only, the
            ladder above the fine always runs
          </div>
        </div>
        <button
          onClick={() =>
            void hostAction('host:updateSettings', { reserveEnabled: !config.reserveEnabled })
          }
          className={cn(
            'shrink-0 text-[10px] font-mono uppercase tracking-wider border rounded-full px-3 py-1 transition-colors',
            config.reserveEnabled
              ? 'text-primary border-primary/40 bg-primary/10'
              : 'text-muted-foreground border-border',
          )}
        >
          {config.reserveEnabled ? 'on' : 'off'}
        </button>
      </div>
      {/* Applies from the next settlement: a company short at year end may cover the gap from
          next year's share, unfined, and owes it next year. */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-foreground">Borrowing</div>
          <div className="text-[10px] text-muted-foreground font-mono">
            cover a shortfall from next year&apos;s auction share (free allocation where there is no
            auction) — no penalty, repaid next year
          </div>
        </div>
        <button
          onClick={() =>
            void hostAction('host:updateSettings', { borrowingEnabled: !config.borrowingEnabled })
          }
          className={cn(
            'shrink-0 text-[10px] font-mono uppercase tracking-wider border rounded-full px-3 py-1 transition-colors',
            config.borrowingEnabled
              ? 'text-primary border-primary/40 bg-primary/10'
              : 'text-muted-foreground border-border',
          )}
        >
          {config.borrowingEnabled ? 'on' : 'off'}
        </button>
      </div>
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-foreground">Market screening</div>
          <div className="text-[10px] text-muted-foreground font-mono">
            flags cornering at each round&apos;s close; only you can penalize
          </div>
        </div>
        <button
          onClick={() =>
            void hostAction('host:updateSettings', { screeningEnabled: !config.screeningEnabled })
          }
          className={cn(
            'shrink-0 text-[10px] font-mono uppercase tracking-wider border rounded-full px-3 py-1 transition-colors',
            config.screeningEnabled
              ? 'text-primary border-primary/40 bg-primary/10'
              : 'text-muted-foreground border-border',
          )}
        >
          {config.screeningEnabled ? 'on' : 'off'}
        </button>
      </div>
      {config.borrowingEnabled &&
        field(
          'Borrowing limit (× next year\'s share)',
          borrowLimit,
          setBorrowLimit,
          borrowLimit.trim() === ''
            ? 'empty = no limit: any shortfall can be borrowed'
            : `up to ${Math.round(Number(borrowLimit) * 100) || 0}% of next year's share`,
        )}
      <div className="pt-1 mt-1 border-t border-border">
        <div className="text-[10px] text-muted-foreground font-mono uppercase tracking-wider mb-2">
          Benchmark free credits (benchmarking mode)
        </div>
        <div className="flex flex-col gap-2">
          {(Object.keys(benchmark) as Industry[]).map((industry) => {
            // Restate the stringency from the value actually in force, so a hand-edit
            // shows immediately how far below the sector average it lands.
            const average = config.sectorAverage[industry]
            const value = Number(benchmark[industry])
            // Signed: the shipped benchmark opens ABOVE the sector average and is tightened
            // under it year by year, so this reads "below" or "above" as the number dictates.
            const gapPct =
              average > 0 && Number.isFinite(value)
                ? Math.round((1 - value / average) * 100)
                : null
            return field(
              industry,
              benchmark[industry],
              (v) => setBenchmark((b) => ({ ...b, [industry]: v })),
              gapPct !== null
                ? `${Math.abs(gapPct)}% ${gapPct >= 0 ? 'below' : 'above'} the ${average.toLocaleString()} t sector average`
                : 'free credits per company',
            )
          })}
        </div>
      </div>
      <div className="pt-1 mt-1 border-t border-border">
        <div className="text-[10px] text-muted-foreground font-mono uppercase tracking-wider mb-2">
          Free allocation share (hybrid mode)
        </div>
        {/* The whole distributional decision of the hybrid mode, one number per sector.
            0 sends that sector to the auction for every tonne; 1 hands it the full
            benchmark. The hint works the share out in credits, because a bare "0.8" does
            not tell an instructor what the sector actually receives. */}
        <div className="flex flex-col gap-2">
          {(Object.keys(hybridShare) as Industry[]).map((industry) => {
            const share = Number(hybridShare[industry])
            const benchmarkValue = Number(benchmark[industry])
            const credits =
              Number.isFinite(share) && Number.isFinite(benchmarkValue)
                ? Math.round(share * benchmarkValue * 10) / 10
                : null
            return field(
              industry,
              hybridShare[industry],
              (v) => setHybridShare((h) => ({ ...h, [industry]: v })),
              share === 0
                ? 'no free credits — buys everything at the auction'
                : credits !== null
                  ? `${credits.toLocaleString()} cr free per company, out of the auction pool`
                  : 'share of the sector benchmark issued free (0–1)',
            )
          })}
        </div>
        <p className="text-[10px] text-muted-foreground font-mono mt-2">
          Free credits are deducted from the auction supply, not added to it — the cap stays
          the same however these are set.
        </p>
      </div>
      <Button
        variant="outline"
        onClick={() => void save()}
        disabled={busy}
        className="font-mono text-xs"
      >
        Save settings
      </Button>
    </div>
  )
}

/**
 * Green subsidy: announce a window in which retrofits are cheaper.
 *
 * The lead time is the event, not a technicality — see `Session.announceSubsidy`. The panel
 * therefore states the rounds the discount will actually apply to, rather than just "in 2
 * rounds", because the instructor is about to say that number out loud to the room.
 */
export function SubsidyPanel({
  subsidy,
  currentYear,
}: {
  subsidy: SubsidyWindow | null
  currentYear: number
}) {
  const { hostAction } = useGame()
  const [rounds, setRounds] = useState('3')
  const [busy, setBusy] = useState(false)

  const announce = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceSubsidy', { rounds: Number(rounds) })
    setBusy(false)
    if (ok) toast.success(`Subsidy announced for ${rounds} round(s)`)
  }
  const cancel = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceSubsidy', { rounds: 0 })
    setBusy(false)
    if (ok) toast.success('Subsidy withdrawn')
  }

  const live = subsidy && currentYear >= subsidy.fromYear && currentYear <= subsidy.toYear
  const pending = subsidy && currentYear < subsidy.fromYear

  return (
    <div className="flex flex-col gap-3">
      {subsidy ? (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-mono',
            live
              ? 'border-primary/50 bg-primary/10 text-primary'
              : 'border-accent/50 bg-accent/10 text-accent',
          )}
        >
          <div className="font-bold">
            {live ? 'RUNNING' : 'ANNOUNCED'} · {Math.round(subsidy.discount * 100)}% off retrofits
          </div>
          <div className="text-muted-foreground mt-0.5">
            Rounds {subsidy.fromYear}–{subsidy.toYear}
            {pending && ` · starts in ${subsidy.fromYear - currentYear}`}
            {live && ` · ${subsidy.toYear - currentYear + 1} round(s) left`}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Announces a discount on abatement investment that starts a couple of rounds from
          now, so the class has to decide whether to retrofit today or wait for it.
        </p>
      )}

      <div className="flex items-end gap-2">
        <div className="flex flex-col gap-1 w-20">
          <label className="text-[10px] font-mono uppercase text-muted-foreground">Rounds</label>
          <Input
            type="number"
            min={1}
            max={20}
            value={rounds}
            onChange={(e) => setRounds(e.target.value)}
            className="font-mono"
          />
        </div>
        <Button onClick={() => void announce()} disabled={busy} className="font-bold flex-1">
          {subsidy ? 'Re-announce' : 'Announce subsidy'}
        </Button>
        {subsidy && (
          <Button variant="outline" onClick={() => void cancel()} disabled={busy} className="font-mono text-xs">
            Withdraw
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * Technology breakthrough: raise the lifetime abatement budget.
 *
 * The cap is the ceiling the budget is raised TO. It is announced to the class rather than
 * quietly applied, because the point is that a new option has opened — a company that was
 * pinned at its old ceiling can suddenly cut further, and it has to notice in order to act.
 */
export function TechPanel({
  unlocks,
  currentYear,
  defaultCap,
  leadRounds,
}: {
  unlocks: TechUnlock[]
  currentYear: number
  defaultCap: number
  leadRounds: number
}) {
  const { hostAction } = useGame()
  const [cap, setCap] = useState(String(defaultCap))
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)

  const announce = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceTech', {
      cap: Number(cap),
      label: label.trim() || undefined,
    })
    setBusy(false)
    if (ok) toast.success(`Breakthrough announced — budget up to ${Math.round(Number(cap) * 100)}%`)
  }
  const withdraw = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceTech', { cancel: true })
    setBusy(false)
    if (ok) toast.success('Latest breakthrough withdrawn')
  }

  const latest = unlocks[unlocks.length - 1]
  const live = latest && currentYear >= latest.fromYear

  return (
    <div className="flex flex-col gap-3">
      {latest ? (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-mono',
            live
              ? 'border-primary/50 bg-primary/10 text-primary'
              : 'border-accent/50 bg-accent/10 text-accent',
          )}
        >
          <div className="font-bold">
            {live ? 'IN FORCE' : 'ANNOUNCED'} · budget up to{' '}
            {Math.round(latest.lifetimeCap * 100)}%
          </div>
          <div className="text-muted-foreground mt-0.5">
            {latest.label} · from round {latest.fromYear}
            {unlocks.length > 1 && ` · ${unlocks.length} announced in total`}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Raises how much of its own emissions a company may ever cut. Announce one when the
          class has spent its budget and the market has nothing left to respond with.
        </p>
      )}

      <div className="flex items-end gap-2">
        <div className="flex flex-col gap-1 w-20">
          <label className="text-[10px] font-mono uppercase text-muted-foreground">New cap</label>
          <Input
            type="number"
            min={0}
            max={1}
            step="0.05"
            value={cap}
            onChange={(e) => setCap(e.target.value)}
            className="font-mono"
          />
        </div>
        <div className="flex flex-col gap-1 flex-1">
          <label className="text-[10px] font-mono uppercase text-muted-foreground">
            Name (optional)
          </label>
          <Input
            value={label}
            placeholder="Carbon capture retrofit"
            onChange={(e) => setLabel(e.target.value)}
            className="font-mono text-xs"
          />
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Button onClick={() => void announce()} disabled={busy} className="font-bold flex-1">
          Announce breakthrough
        </Button>
        {latest && (
          <Button variant="outline" onClick={() => void withdraw()} disabled={busy} className="font-mono text-xs">
            Withdraw
          </Button>
        )}
      </div>
      {leadRounds > 0 && (
        <p className="text-[10px] font-mono text-muted-foreground">
          Takes effect {leadRounds} round{leadRounds === 1 ? '' : 's'} after announcing.
        </p>
      )}
    </div>
  )
}

/**
 * Energy crisis: gas is short, coal comes back, and the whole class emits more.
 *
 * The one event with no lead time, so the panel's job is different from the other two. They
 * tell the instructor what they are about to promise the room; this one tells them **which
 * round the shock will land in**, because that is the only part they cannot read off the
 * button. Emissions are drawn once, at the end of a round, so declaring it during cap,
 * reveal or trade hits the round on screen — and declaring it on the year-summary screen,
 * where the numbers are already settled, cannot, so it opens next round instead.
 *
 * Landing it mid-trade is the sharpest version and worth saying out loud: the class watches
 * its own gap open and has to re-cover it at whatever the book is asking.
 */
export function EnergyCrisisPanel({
  crisis,
  currentYear,
  magnitude,
  landsIn,
}: {
  crisis: EnergyCrisis | null
  currentYear: number
  magnitude: number
  /**
   * The round a crisis declared now would open in, straight from the server — this round
   * while its emissions are undrawn, the next once they are. Not re-derived from the phase
   * here: the server owns that rule and the instructor is about to read this number out.
   */
  landsIn: number
}) {
  const { hostAction } = useGame()
  const [rounds, setRounds] = useState('3')
  const [busy, setBusy] = useState(false)

  const pct = Math.round(magnitude * 100)
  const immediate = landsIn === currentYear

  const declare = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceEnergyCrisis', { rounds: Number(rounds) })
    setBusy(false)
    if (ok) toast.success(`Energy crisis — emissions +${pct}% from round ${landsIn}`)
  }
  const lift = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceEnergyCrisis', { rounds: 0 })
    setBusy(false)
    if (ok) toast.success('Energy crisis lifted — emissions return to trend')
  }

  const live = crisis !== null && currentYear >= crisis.fromYear && currentYear <= crisis.toYear
  const pending = crisis !== null && currentYear < crisis.fromYear
  const over = crisis !== null && currentYear > crisis.toYear

  return (
    <div className="flex flex-col gap-3">
      {crisis ? (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-mono',
            over
              ? 'border-border bg-card text-muted-foreground'
              : 'border-destructive/50 bg-destructive/10 text-destructive',
          )}
        >
          <div className="font-bold">
            {over ? 'RESOLVED' : live ? 'RUNNING' : 'DECLARED'} · emissions{' '}
            {over ? 'back to trend' : `+${Math.round(crisis.magnitude * 100)}%`}
          </div>
          <div className="text-muted-foreground mt-0.5">
            Rounds {crisis.fromYear}–{crisis.toYear}
            {pending && ` · opens next round`}
            {live && ` · ${crisis.toYear - currentYear + 1} round(s) left`}
            {over && ` · emissions stepped back down in round ${crisis.toYear + 1}`}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Coal returns to the grid and every company emits {pct}% more. No lead time and no
          warning — the class finds out by watching its own gap open, which is the lesson.
        </p>
      )}

      <div className="flex items-end gap-2">
        <div className="flex flex-col gap-1 w-20">
          <label className="text-[10px] font-mono uppercase text-muted-foreground">Rounds</label>
          <Input
            type="number"
            min={1}
            max={20}
            value={rounds}
            onChange={(e) => setRounds(e.target.value)}
            className="font-mono"
          />
        </div>
        <Button
          onClick={() => void declare()}
          disabled={busy}
          variant="destructive"
          className="font-bold flex-1"
        >
          {live ? 'Extend crisis' : 'Declare crisis'}
        </Button>
        {(live || pending) && (
          <Button variant="outline" onClick={() => void lift()} disabled={busy} className="font-mono text-xs">
            Lift early
          </Button>
        )}
      </div>
      <p className="text-[10px] font-mono text-muted-foreground">
        {live
          ? `Extending runs it ${rounds || 0} more round(s) from round ${landsIn} — the step up has already been taken and is not repeated.`
          : immediate
            ? `Lands in round ${landsIn} — this round, before its emissions are drawn.`
            : `Lands in round ${landsIn}: this round's emissions are already drawn.`}
      </p>
    </div>
  )
}

/**
 * Interest-rate cut — the covert event, and the only panel here that has to state what the
 * class is NOT being told.
 *
 * The instructor needs three things this card exists to give them: the two magnitudes (which
 * exist nowhere on a player's screen), the fact that they pull in opposite directions, and an
 * explicit reminder that the room gets the headline alone. Without the last one an instructor
 * would reasonably assume the class can see what the other two events announce, and would
 * explain the mechanics out loud — which is the one action that undoes the event.
 */
export function RateCutPanel({
  rateCut,
  currentYear,
  rounds,
  investmentDiscount,
  demandIncrease,
  landsIn,
}: {
  rateCut: RateCut | null
  currentYear: number
  rounds: number
  investmentDiscount: number
  demandIncrease: number
  /** The round a cut triggered now would open in — from the server, see EnergyCrisisPanel. */
  landsIn: number
}) {
  const { hostAction } = useGame()
  const [busy, setBusy] = useState(false)

  const investPct = Math.round(investmentDiscount * 100)
  const demandPct = Math.round(demandIncrease * 100)

  const cut = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceRateCut', {})
    setBusy(false)
    if (ok) toast.success(`Rates cut — ${rounds} round(s) from round ${landsIn}`)
  }
  const end = async () => {
    setBusy(true)
    const ok = await hostAction('host:announceRateCut', { cancel: true })
    setBusy(false)
    if (ok) toast.success('Rate cut ended — financing and demand back to normal')
  }

  const live = rateCut !== null && currentYear >= rateCut.fromYear && currentYear <= rateCut.toYear
  const pending = rateCut !== null && currentYear < rateCut.fromYear
  const over = rateCut !== null && currentYear > rateCut.toYear

  return (
    <div className="flex flex-col gap-3">
      {rateCut ? (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-mono',
            over
              ? 'border-border bg-card text-muted-foreground'
              : 'border-insight/50 bg-insight/10 text-insight',
          )}
        >
          <div className="font-bold">
            {over ? 'ENDED' : live ? 'RUNNING' : 'TRIGGERED'} · retrofits −
            {Math.round(rateCut.investmentDiscount * 100)}% · emissions +
            {Math.round(rateCut.demandIncrease * 100)}%
          </div>
          <div className="text-muted-foreground mt-0.5">
            Rounds {rateCut.fromYear}–{rateCut.toYear}
            {pending && ' · opens next round'}
            {live && ` · ${rateCut.toYear - currentYear + 1} round(s) left`}
            {over && ` · both arms unwound in round ${rateCut.toYear + 1}`}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Cheap credit for {rounds} rounds, pulling two ways at once: retrofits cost{' '}
          {investPct}% less, and the demand it creates puts emissions {demandPct}% above trend.
          Whether a company comes out ahead depends on which one it answers.
        </p>
      )}

      <Button onClick={() => void cut()} disabled={busy} className="font-bold w-full">
        {live ? 'Extend rate cut' : 'Cut interest rates'}
      </Button>
      {(live || pending) && (
        <Button variant="outline" onClick={() => void end()} disabled={busy} className="font-mono text-xs">
          End cut early
        </Button>
      )}

      {/* The whole point of the event, and the one thing an instructor could accidentally
          give away. Worth a box rather than a line. */}
      <div className="rounded-lg border border-dashed border-border px-3 py-2">
        <div className="text-[10px] font-mono uppercase tracking-wider text-muted-foreground mb-1">
          The class is told
        </div>
        <p className="text-[11px] font-mono text-foreground">
          “FED cuts interest rates — global interest rates are expected to fall.”
        </p>
        <p className="text-[10px] font-mono text-muted-foreground mt-1">
          Neither number above reaches a player screen. They see a cheaper retrofit quote and a
          higher emission forecast, with nothing linking the two — working that out is the
          exercise, so don't explain it to the room.
        </p>
      </div>
    </div>
  )
}

/**
 * Nuclear plants closing — permanent, unlike the energy crisis: one step up and no step back
 * down. Announced ahead, so the class can cover or abate before it bites; withdrawable only
 * until it lands.
 */
export function NuclearPanel({
  closure,
  currentYear,
  config,
}: {
  closure: NuclearClosure | null
  currentYear: number
  config: HostConfigView
}) {
  const { hostAction } = useGame()
  const [busy, setBusy] = useState(false)
  const pct = (x: number) => Math.round(x * 100)
  const sectors = Object.entries(config.nuclearSectorMagnitude)
    .map(([industry, m]) => `${industry} +${pct(m ?? 0)}%`)
    .join(', ')

  const act = async (cancel: boolean) => {
    setBusy(true)
    const ok = await hostAction('host:announceNuclear', cancel ? { cancel: true } : {})
    setBusy(false)
    if (ok) toast.success(cancel ? 'Nuclear closure withdrawn' : 'Nuclear closure announced')
  }

  const landed = closure !== null && currentYear >= closure.fromYear
  return (
    <div className="flex flex-col gap-3">
      {closure ? (
        <div
          className={cn(
            'rounded-lg border px-3 py-2 text-xs font-mono',
            'border-destructive/50 bg-destructive/10 text-destructive',
          )}
        >
          <div className="font-bold">
            {landed ? 'IN FORCE' : 'ANNOUNCED'} · emissions +{pct(closure.magnitude)}%
            {Object.entries(closure.sectorMagnitude).map(([i, m]) => ` · ${i} +${pct(m ?? 0)}%`)}
          </div>
          <div className="text-muted-foreground mt-0.5">
            {landed ? `Since round ${closure.fromYear} — for good` : `From round ${closure.fromYear}, for good`}
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Carbon-free baseload leaves the grid for good and fossil plants fill the gap. Every
          company emits {pct(config.nuclearMagnitude)}% more{sectors ? ` (${sectors})` : ''}, from{' '}
          {config.nuclearLeadRounds === 0 ? 'this round' : `${config.nuclearLeadRounds} round(s) after the announcement`}.
          Unlike the energy crisis it never steps back down.
        </p>
      )}
      {!closure && (
        <Button onClick={() => void act(false)} disabled={busy} variant="destructive" className="font-bold w-full">
          Announce closure
        </Button>
      )}
      {closure && !landed && (
        <Button variant="outline" onClick={() => void act(true)} disabled={busy} className="font-mono text-xs">
          Withdraw before it lands
        </Button>
      )}
    </div>
  )
}

/**
 * The hybrid free allocation cut: every free share × the configured factor, for good, from the
 * next allocation on. The cap does not move, so the cut is sold at the auction instead. Off in
 * every other mode — there is no auction there for it to go to.
 */
export function FreeCutPanel({
  cut,
  currentYear,
  capMode,
  config,
}: {
  cut: FreeAllocationCut | null
  currentYear: number
  capMode: CapMode | null
  config: HostConfigView
}) {
  const { hostAction } = useGame()
  const [busy, setBusy] = useState(false)
  const pct = Math.round((1 - config.freeCutFactor) * 100)
  const hybrid = capMode === 'hybrid'

  const act = async (cancel: boolean) => {
    setBusy(true)
    const ok = await hostAction('host:announceFreeCut', cancel ? { cancel: true } : {})
    setBusy(false)
    if (ok) toast.success(cancel ? 'Free allocation cut withdrawn' : 'Free allocation cut announced')
  }

  const inForce = cut !== null && currentYear >= cut.fromYear
  return (
    <div className="flex flex-col gap-3">
      {cut ? (
        <div className="rounded-lg border px-3 py-2 text-xs font-mono border-insight/50 bg-insight/10 text-insight">
          <div className="font-bold">
            {inForce ? 'IN FORCE' : 'ANNOUNCED'} · free allocation −{Math.round((1 - cut.factor) * 100)}%
          </div>
          <div className="text-muted-foreground mt-0.5">
            {inForce ? `Since round ${cut.fromYear}` : `From round ${cut.fromYear}`} · the cut is sold at the auction
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          {hybrid
            ? `Every sector's free share is cut by ${pct}%, for good, from the next allocation. The cap does not move: what is no longer given away is sold at the auction.`
            : 'Hybrid mode only — under this mode there is no auction for the cut to go to.'}
        </p>
      )}
      {!cut && (
        <Button onClick={() => void act(false)} disabled={busy || !hybrid} className="font-bold w-full">
          Cut free allocation
        </Button>
      )}
      {cut && !inForce && (
        <Button variant="outline" onClick={() => void act(true)} disabled={busy} className="font-mono text-xs">
          Withdraw before it is issued
        </Button>
      )}
    </div>
  )
}

/**
 * The borrowing referendum, from the host's side: set the cap and the two clocks, open it in a
 * year summary, follow the chat (and speak in it, as "Regulator") and the live count. Next year
 * stays locked until the vote closes.
 */
export function ReferendumHostPanel({ snap }: { snap: HostSnapshot }) {
  const { hostAction } = useGame()
  const { config } = snap
  const [frac, setFrac] = useState(String(Math.round(config.referendumBorrowLimitFrac * 1000) / 10))
  const [chatSeconds, setChatSeconds] = useState(String(config.referendumChatSeconds))
  const [voteSeconds, setVoteSeconds] = useState(String(config.referendumVoteSeconds))
  const [busy, setBusy] = useState(false)
  const r = snap.referendum
  const open = r !== null && r.stage !== 'closed'
  const canOpen = snap.phase === 'yearSummary' && config.borrowingEnabled && !open

  const start = async () => {
    setBusy(true)
    const ok = await hostAction('host:openReferendum', {
      frac: Number(frac) / 100,
      chatSeconds: Number(chatSeconds),
      voteSeconds: Number(voteSeconds),
    })
    setBusy(false)
    if (ok) toast.success('Referendum open — discussion first, then the vote')
  }

  return (
    <div className="flex flex-col gap-3">
      {snap.borrowLimitRule && (
        <div className="rounded-lg border px-3 py-2 text-xs font-mono border-primary/50 bg-primary/10 text-primary">
          <div className="font-bold">
            BORROWING CAPPED · {Math.round(snap.borrowLimitRule.frac * 1000) / 10}% of planned emission
          </div>
          <div className="text-muted-foreground mt-0.5">Voted in · from round {snap.borrowLimitRule.fromYear}</div>
        </div>
      )}

      {r && (open || r.year === snap.currentYear) ? (
        <div className="flex flex-col gap-2">
          <div className="text-xs font-mono">
            <span className="font-bold">{stageLabel(r.stage)}</span>
            {r.live && r.stage === 'vote' && (
              <span className="text-muted-foreground">
                {' '}· {r.live.yes} yes · {r.live.no} no · {r.live.eligible - r.live.yes - r.live.no} not yet
              </span>
            )}
          </div>
          <p className="text-[11px] font-mono text-muted-foreground">{proposalText(r.proposal, r.appliesFrom)}</p>
          {open && <StageClock view={r} />}
          <ChatLog messages={r.chat} empty="No messages yet." />
          {r.stage === 'chat' && <ChatInput onSend={(text) => hostAction('host:referendumChat', { text })} />}
          {r.result && <ResultLine result={r.result} appliesFrom={r.appliesFrom} />}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground font-mono">
          Put a borrowing cap to the class in a year summary: they talk it over, then vote. One
          company, one vote; bots and agents vote by their own borrowing record. If it passes, no
          company may borrow more than the cap × its planned emission from the next round.
        </p>
      )}

      {!open && (
        <div className="flex items-end gap-2">
          {[
            ['Cap % of emissions', frac, setFrac],
            ['Chat s', chatSeconds, setChatSeconds],
            ['Vote s', voteSeconds, setVoteSeconds],
          ].map(([label, value, set]) => (
            <div key={label as string} className="flex flex-col gap-1 w-24">
              <label className="text-[10px] font-mono uppercase text-muted-foreground">{label as string}</label>
              <Input
                type="number"
                min={0}
                value={value as string}
                onChange={(e) => (set as (v: string) => void)(e.target.value)}
                className="font-mono"
              />
            </div>
          ))}
          <Button onClick={() => void start()} disabled={busy || !canOpen} className="font-bold flex-1">
            Open referendum
          </Button>
        </div>
      )}
      {!open && !canOpen && (
        <p className="text-[10px] font-mono text-muted-foreground">
          {config.borrowingEnabled ? 'Opens in a year summary.' : 'Borrowing is switched off in this game.'}
        </p>
      )}
    </div>
  )
}
