import { Gavel, ScanSearch } from 'lucide-react'
import { useEffect, useRef, type ReactNode } from 'react'
import { toast } from 'sonner'
import type { InvestigationNotice, PlayerSnapshot } from '@shared/types'
import { cn } from '../../components/game/theme'
import { newAlert, toldSoFar, type ToldSoFar } from './investigationAlerts'

const INVESTIGATED = 'You are under investigation by the authority!'
const PENALIZED = 'The authority has penalized you!'

const t = (tonnes: number) => `${tonnes.toLocaleString()} t`
const euro = (v: number) => `€${Math.round(v).toLocaleString()}`

/**
 * What the authority (the instructor's screening list) has on this company, above every stage: that
 * it is under investigation, why, what a penalty would cost, and what a penalty has taken. Nothing
 * happens by itself; the instructor decides.
 */
export function InvestigationBanner({ snap }: { snap: PlayerSnapshot }) {
  const notice = snap.you.investigation
  useAlerts(notice, snap.currentYear)
  if (!notice) return null
  const { level, latest } = notice
  const settled = snap.phase === 'yearSummary'
  return (
    <>
      {latest && (
        <Notice serious icon={<Gavel size={18} />} title={PENALIZED}>
          {latest.qty > 0 && (
            <p>
              It took back <strong className="text-foreground">{t(latest.qty)}</strong> of your credits, everything above{' '}
              {notice.limit}× what you need, and put them on sale at €{latest.price.toLocaleString()}.
            </p>
          )}
          {latest.charged > 0 && (
            <p>
              It charged you <strong className="text-foreground">{euro(latest.charged)}</strong>: the{' '}
              {euro(latest.profit)} extra profit you made reselling stockpiled credits, plus a {notice.fineMultiple}×
              fine.
            </p>
          )}
          {notice.penalties > 1 && (
            <p>
              {notice.penalties} penalties so far: {t(notice.takenTotal)} taken back, {euro(notice.chargedTotal)} charged.
            </p>
          )}
        </Notice>
      )}
      {level && (
        <Notice serious={level === 'red'} icon={<ScanSearch size={18} />} title={INVESTIGATED}>
          {notice.stockpiling && (
            <p>
              You are stockpiling credits: you {settled ? 'held' : 'hold'}{' '}
              <strong className="text-foreground">{t(notice.held)}</strong> but {settled ? 'needed' : 'need'} only{' '}
              <strong className="text-foreground">{t(notice.need)}</strong> this year. The limit is {notice.limit}× your
              need.
            </p>
          )}
          {notice.charge > 0 && (
            <p>
              You made <strong className="text-foreground">{euro(notice.profit)}</strong> extra profit reselling
              stockpiled credits.
            </p>
          )}
          {notice.reasons.length > 0 && (
            <>
              <p>It looks like you are cornering the market:</p>
              <ul className="list-disc pl-5 text-xs">
                {notice.reasons.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </>
          )}
          <p>
            The authority can {consequences(notice).join(', and ')}.
            {notice.stockpiling && ' Stop buying until you have used some of them up.'}
          </p>
        </Notice>
      )}
    </>
  )
}

/** What a penalty would do now. */
function consequences(n: InvestigationNotice): string[] {
  const out: string[] = []
  if (n.over > 0) out.push(`take back the ${t(n.over)} you hold above ${n.limit}× your need`)
  else if (n.stockpiling || n.charge === 0) out.push(`take back what you hold above ${n.limit}× your need`)
  if (n.charge > 0) out.push(`charge you ${euro(n.charge)} (that profit, plus a ${n.fineMultiple}× fine)`)
  else out.push(`charge back any profit you make reselling them, plus a ${n.fineMultiple}× fine`)
  return out
}

function Notice({
  serious,
  icon,
  title,
  children,
}: {
  serious: boolean
  icon: ReactNode
  title: string
  children: ReactNode
}) {
  return (
    <div
      role="alert"
      className={cn(
        'mb-4 flex gap-3 rounded-xl border-2 p-4',
        serious ? 'border-destructive/70 bg-destructive/15' : 'border-accent/70 bg-accent/15',
      )}
    >
      <span className={cn('mt-0.5 shrink-0', serious ? 'text-destructive' : 'text-accent')}>{icon}</span>
      <div className="flex min-w-0 flex-col gap-1 text-sm text-muted-foreground">
        <strong className={cn('text-base', serious ? 'text-destructive' : 'text-accent')}>{title}</strong>
        {children}
      </div>
    </div>
  )
}

/** Clear of the banner: at the bottom on a wide screen; on a phone at the top, off the order buttons. */
const alertPosition = () => (window.matchMedia('(min-width: 768px)').matches ? 'bottom-center' : 'top-center')

/** The same news as a pop-up: the banner may be scrolled off screen while the student trades. */
function useAlerts(notice: InvestigationNotice | null, year: number | null) {
  const told = useRef<ToldSoFar | null>(null)
  told.current ??= toldSoFar(notice, year)
  useEffect(() => {
    const alert = newAlert(notice, year, told.current!)
    if (!alert || !notice) return
    if (alert === 'penalty') {
      const { qty = 0, charged = 0 } = notice.latest ?? {}
      const lost = [qty > 0 ? `${t(qty)} taken back` : '', charged > 0 ? `${euro(charged)} charged` : ''].filter(Boolean)
      toast.error(PENALIZED, { description: lost.join(' · '), duration: 10_000, position: alertPosition() })
    } else {
      toast.warning(INVESTIGATED, {
        description: notice.stockpiling
          ? `You are stockpiling: you hold ${t(notice.held)} but need only ${t(notice.need)}.`
          : 'See why at the top of the page.',
        duration: 8_000,
        position: alertPosition(),
      })
    }
  }, [notice, year])
}
