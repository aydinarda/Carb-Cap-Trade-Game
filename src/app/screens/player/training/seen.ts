import type { PlayerSnapshot } from '@shared/types'

const SEEN_KEY = 'capgame:training-seen'

/** One company in one room: a student who joins another game is offered the training again. */
const idOf = (snap: PlayerSnapshot) => `${snap.roomCode}:${snap.you.id}`

export function trainingSeen(snap: PlayerSnapshot): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === idOf(snap)
  } catch {
    return false
  }
}

export function markTrainingSeen(snap: PlayerSnapshot) {
  try {
    localStorage.setItem(SEEN_KEY, idOf(snap))
  } catch {
    /* private mode: a reload in the lobby shows it once more */
  }
}
