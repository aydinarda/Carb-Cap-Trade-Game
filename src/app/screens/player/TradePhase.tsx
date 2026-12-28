import { useState } from 'react'
import type { PlayerSnapshot } from '@shared/types'
import { useCountdown } from '../../components/game/useCountdown'
import { AuctionResultScreen } from './AuctionResultScreen'
import { TradeStageScreen } from './TradeStageScreen'

/**
 * The trade stage: after an auction, first what this company's bid won, then the market.
 *
 * The server decides how long (`auctionResultMs`) and keeps the bots and agents still for the same
 * time. A page reloaded meanwhile picks up what is left of it. Mount it once per market (keyed by
 * year), as its countdown starts from the first snapshot it is given.
 */
export function TradePhase({ snap }: { snap: PlayerSnapshot }) {
  const [total] = useState(() => snap.auctionResultMs ?? 0)
  const left = useCountdown(snap.auctionResultMs ?? null)
  if (left > 0) return <AuctionResultScreen snap={snap} left={left} total={total} />
  return <TradeStageScreen snap={snap} />
}
