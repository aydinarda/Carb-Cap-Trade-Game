import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Session } from '../../../../../server/session'
import { playerSnapshot } from '../../../../../server/views'
import { GameProvider } from '../../../net/GameContext'
import { PlayerShell } from '../PlayerRoute'

/** Bob's whole page as text, the way his browser draws it. */
const page = (s: Session, id = 'P2') =>
  renderToStaticMarkup(
    <GameProvider>
      <PlayerShell snap={playerSnapshot(s, id)} body={<i />} />
    </GameProvider>,
  )
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')

/** Bob buys 1,000 t at 30 from Alice, far more than he needs. */
function stocked(): Session {
  const s = new Session('auctioning', 1)
  s.addPlayer('Alice', 'Power & Utilities')
  s.addPlayer('Bob', 'Transport')
  s.startYear()
  s.submitBid('P1', s.currentYearRecord()!.regulatorPool, 30)
  s.closeCapStage()
  s.openTrade()
  s.placeOrder('P1', 'sell', 1000, 30)
  s.placeOrder('P2', 'buy', 1000, 30)
  return s
}
const INVESTIGATED = 'You are under investigation by the authority!'
const PENALIZED = 'The authority has penalized you!'

describe('what a company on the instructor’s list sees', () => {
  it('stockpiling: what it holds, what it needs, what a penalty would take', () => {
    const s = stocked()
    const text = page(s)
    expect(text).toContain(INVESTIGATED)
    expect(text).toContain('You are stockpiling credits: you hold 1,000 t but need only')
    expect(text).toContain(`take back the ${s.screeningTakeable('P2').toLocaleString()} t you hold above 1.3× your need`)
    expect(text).toContain('charge back any profit you make reselling them, plus a 3× fine')
    expect(text).not.toContain(PENALIZED)
    expect(page(s, 'P1')).not.toContain('authority')
  })

  it('credits taken back: the penalty, and no investigation any more', () => {
    const s = stocked()
    const { qty } = s.screeningPenalize('P2')
    const text = page(s)
    expect(text).toContain(PENALIZED)
    expect(text).toContain(`It took back ${qty.toLocaleString()} t of your credits`)
    expect(text).not.toContain(INVESTIGATED)
  })

  it('profit from reselling: what it made and the bill, before and after the penalty', () => {
    const s = stocked()
    s.closeTrade()
    s.advanceYear()
    s.submitBid('P1', s.currentYearRecord()!.regulatorPool, 140)
    s.closeCapStage()
    s.openTrade()
    const held = s.creditsHeld('P2')
    s.placeOrder('P2', 'sell', held, 150)
    s.placeOrder('P1', 'buy', held, 150)
    const before = page(s)
    const euro = (v: number) => `€${Math.round(v).toLocaleString()}`
    const profit = s.screeningOpenProfit('P2')
    expect(before).toContain(INVESTIGATED)
    expect(before).toContain(`You made ${euro(profit)} extra profit reselling stockpiled credits`)
    expect(before).toContain(`The authority can charge you ${euro(profit * 4)} (that profit, plus a 3× fine).`)
    expect(before).not.toContain('Stop buying')
    const { charged } = s.screeningPenalize('P2')
    expect(page(s)).toContain(`It charged you ${euro(charged)} : the ${euro(profit)} extra profit you made`)
  })
})
