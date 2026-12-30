import { Pointer } from 'lucide-react'
import { motion, MotionConfig } from 'motion/react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { Button } from '../../../components/ui/button'
import { cn } from '../../../components/game/theme'
import type { TourStep } from './steps'

interface Box {
  top: number
  left: number
  width: number
  height: number
}

/** Air between the thing pointed at and the edge of the light on it. */
const PAD = 8
/** Room a bubble needs above or below the light, its gap included. */
const BUBBLE_H = 128
const BUBBLE_W = 288
const EDGE = 12
/** The bar with Skip, kept clear when a step is scrolled into view. */
const BAR_H = 52

/**
 * The dimmed page with one thing lit on it, a finger and a bubble. The lit thing is the real
 * control: a tap goes through to it, and everywhere else is covered.
 */
export function TourOverlay({
  root,
  step,
  text,
  index,
  count,
  gameStarted,
  onNext,
  onExit,
}: {
  /** The practice page: the room's own page, hidden behind it, carries the same marks. */
  root: RefObject<HTMLElement>
  step: TourStep
  text: string
  index: number
  count: number
  /** The class has moved on while the student is in here. */
  gameStarted: boolean
  onNext: () => void
  onExit: () => void
}) {
  const box = useTargetBox(root, step)
  const bubble = useRef<HTMLButtonElement>(null)
  const look = step.until === 'tap'

  // A click on the lit control moves the step on, after the control itself has handled it.
  useEffect(() => {
    if (step.until !== 'click') return
    const onClick = (e: MouseEvent) => {
      const el = findTarget(root.current, step.target)
      if (el && e.target instanceof Node && el.contains(e.target)) onNext()
    }
    document.addEventListener('click', onClick)
    return () => document.removeEventListener('click', onClick)
  }, [onNext, root, step])

  // The keyboard follows the light: Enter does what a tap would.
  useEffect(() => {
    if (look) bubble.current?.focus({ preventScroll: true })
    else findTarget(root.current, step.target)?.focus({ preventScroll: true })
  }, [look, root, step])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onExit()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onExit])

  const cover = 'fixed z-40'
  return (
    <MotionConfig reducedMotion="user">
      {box ? (
        <>
          {/* Four covers round the light take every tap outside it; the light itself lets them through. */}
          <div className={cover} style={{ top: 0, left: 0, right: 0, height: Math.max(0, box.top) }} />
          <div className={cover} style={{ top: box.top + box.height, left: 0, right: 0, bottom: 0 }} />
          <div className={cover} style={{ top: box.top, left: 0, width: Math.max(0, box.left), height: box.height }} />
          <div className={cover} style={{ top: box.top, left: box.left + box.width, right: 0, height: box.height }} />
          <motion.div
            aria-hidden="true"
            className="pointer-events-none fixed z-40 rounded-xl border-2 border-primary"
            style={{ ...box, boxShadow: '0 0 0 200vmax rgba(1,12,8,0.78)' }}
          >
            <motion.div
              className="absolute -inset-0.5 rounded-xl border-2 border-primary"
              animate={{ scale: [1, 1.06], opacity: [0.8, 0] }}
              transition={{ duration: 1.3, repeat: Infinity, ease: 'easeOut' }}
            />
          </motion.div>
        </>
      ) : (
        <div className={cn(cover, 'inset-0 bg-[rgba(1,12,8,0.82)]')} />
      )}

      {/* Something only to look at: a tap anywhere goes on. */}
      {look && step.target !== null && (
        <button type="button" tabIndex={-1} aria-hidden="true" className="fixed inset-0 z-40 cursor-pointer" onClick={onNext} />
      )}

      {box && !look && (
        <motion.div
          aria-hidden="true"
          className="pointer-events-none fixed z-40 text-primary drop-shadow-[0_2px_6px_rgba(0,0,0,0.9)]"
          style={{ top: box.top + box.height - 14, left: Math.min(box.left + box.width / 2, window.innerWidth - 44) }}
          animate={{ y: [8, 0, 8] }}
          transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
        >
          <Pointer size={34} fill="#021910" />
        </motion.div>
      )}

      {step.target === null ? (
        <div className="fixed inset-0 z-40 flex items-center justify-center p-6">
          <div role="dialog" aria-label={text} className="flex flex-col items-center gap-5 rounded-2xl border border-primary/50 bg-card px-10 py-8">
            <p className="text-2xl font-black text-foreground" style={{ fontFamily: "'Unbounded', sans-serif" }}>
              {text}
            </p>
            <Button autoFocus onClick={onNext} className="h-11 px-8 font-bold">
              {gameStarted ? 'Go to the game' : 'Start'}
            </Button>
          </div>
        </div>
      ) : (
        box && (
          <div className="pointer-events-none fixed z-40" style={bubbleStyle(box, look)}>
            <button
              ref={bubble}
              type="button"
              tabIndex={look ? 0 : -1}
              onClick={look ? onNext : undefined}
              className={cn(
                'w-full rounded-xl border border-primary/60 bg-card px-4 py-3 text-center shadow-lg shadow-black/50 outline-none',
                look && 'pointer-events-auto cursor-pointer',
              )}
            >
              <span aria-live="polite" className="block text-balance text-base font-bold leading-snug text-foreground">
                {text}
              </span>
              {look && <span className="mt-1 block text-xs font-mono text-primary">tap to go on</span>}
            </button>
          </div>
        )
      )}

      <div className="fixed inset-x-0 top-0 z-40 flex items-center justify-between gap-3 border-b border-primary/30 bg-background px-4 py-2">
        <span className="flex items-center gap-3 text-xs font-mono uppercase tracking-wider text-primary">
          Practice
          <span className="flex gap-1" aria-label={`Step ${index + 1} of ${count}`}>
            {Array.from({ length: count }, (_, i) => (
              <span key={i} className={cn('h-1.5 w-1.5 rounded-full', i <= index ? 'bg-primary' : 'bg-border')} />
            ))}
          </span>
        </span>
        <span className="flex items-center gap-3">
          {gameStarted && <span className="hidden text-xs font-mono text-accent sm:inline">the game is running</span>}
          <Button
            size="sm"
            variant={gameStarted ? 'default' : 'outline'}
            onClick={onExit}
            className="font-bold"
          >
            {gameStarted ? 'Go to the game' : 'Skip'}
          </Button>
        </span>
      </div>
    </MotionConfig>
  )
}

function findTarget(root: HTMLElement | null, name: string | null): HTMLElement | null {
  return name === null ? null : (root?.querySelector<HTMLElement>(`[data-tour="${name}"]`) ?? null)
}

/**
 * Where the step's target is on screen, followed frame by frame: the page scrolls to it, panels
 * above it grow, a phone turns. Read in one place instead of listening for each of those.
 */
function useTargetBox(root: RefObject<HTMLElement>, step: TourStep): Box | null {
  const [box, setBox] = useState<Box | null>(null)
  useEffect(() => {
    if (step.target === null) {
      setBox(null)
      return
    }
    let frame = 0
    let scrolled = false
    const follow = () => {
      const el = findTarget(root.current, step.target)
      if (el) {
        const r = el.getBoundingClientRect()
        if (!scrolled) {
          scrolled = true
          bringIntoView(r)
        }
        const now = { top: r.top - PAD, left: r.left - PAD, width: r.width + 2 * PAD, height: r.height + 2 * PAD }
        setBox((old) =>
          old && (['top', 'left', 'width', 'height'] as const).every((k) => Math.abs(old[k] - now[k]) < 0.5) ? old : now,
        )
      }
      frame = requestAnimationFrame(follow)
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [root, step])
  return box
}

/** Scrolls so the target has room for its bubble; a target taller than the screen shows its top. */
function bringIntoView(r: DOMRect) {
  const free = window.innerHeight - BAR_H - BUBBLE_H
  const top = r.height > free ? BAR_H + EDGE : BAR_H + (free - r.height) / 2
  const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  window.scrollTo({ top: window.scrollY + r.top - top, behavior: smooth ? 'smooth' : 'auto' })
}

/** Under the light if there is room, else over it, else along the bottom of the screen. */
function bubbleStyle(box: Box, look: boolean): React.CSSProperties {
  const width = Math.min(BUBBLE_W, window.innerWidth - 2 * EDGE)
  const middle = box.left + box.width / 2 - width / 2
  const left = Math.min(Math.max(EDGE, middle), window.innerWidth - width - EDGE)
  // The finger hangs under the light, so the bubble starts below it.
  const gap = look ? 12 : 30
  const below = box.top + box.height + gap
  if (below + BUBBLE_H <= window.innerHeight) return { top: below, left, width }
  if (box.top - 12 - BUBBLE_H >= BAR_H) return { bottom: window.innerHeight - box.top + 12, left, width }
  return { bottom: EDGE, left, width }
}
