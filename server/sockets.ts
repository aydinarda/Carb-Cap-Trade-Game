import type { Ack, SocketAuth } from '../shared/events'
import { Broadcaster, type AppSocket, type IO } from './broadcaster'
import { AUCTION_RESULT_MS, HOST_KEY, SEED } from './config'
import { traceConnection, traceDrop, traceResume } from './connLog'
import { agents } from './rl/manager'
import { GameError, Session, SessionStore } from './session'

export const store = new SessionStore()

function fail(ack: Ack<never>, error: unknown) {
  if (error instanceof GameError) {
    // The CODE travels with the message. A caller that needs to tell an expected refusal
    // (no shorting, retrofits are permanent) from a real fault could otherwise only pattern
    // match on English prose — which silently reclassifies every rejection the moment
    // somebody rewords an error string.
    ack({ ok: false, error: error.message, code: error.code })
  } else {
    console.error(error)
    ack({ ok: false, error: 'Unexpected server error.' })
  }
}

/**
 * Wraps a host action: validates the socket is this session's host, runs, pushes.
 *
 * Host actions flush immediately rather than coalescing. They are all phase transitions,
 * roster edits or settings changes — a handful per year, driven off a projector, where a
 * delay between clicking "Open the market" and the class seeing it would be noticed.
 */
function hostAction(
  broadcaster: Broadcaster,
  socket: AppSocket,
  ack: Ack,
  action: (session: Session) => void,
) {
  try {
    const session = socket.data.role === 'host' && socket.data.roomCode
      ? store.get(socket.data.roomCode)
      : undefined
    if (!session) throw new GameError('NOT_HOST', 'Not authorized as host.')
    action(session)
    ack({ ok: true })
    broadcaster.flushNow(session)
  } catch (error) {
    fail(ack, error)
  }
}

/** How often the referendum clock moves stages on. The screens run their bars down locally. */
const REFERENDUM_TICK_MS = 250

export function registerSockets(io: IO): Broadcaster {
  const broadcaster = new Broadcaster(io)

  // The referendum's clock: chat → vote → closed, in every room that has one running. Here
  // rather than in `index.ts` so the play and table servers, which reuse these sockets, run it too.
  setInterval(() => {
    const now = Date.now()
    for (const session of store.activeSessions()) {
      if (session.referendumTick(now)) broadcaster.flushNow(session)
    }
  }, REFERENDUM_TICK_MS).unref()

  io.use((socket, next) => {
    // Reconnect path: map handshake token back to an identity
    const auth = socket.handshake.auth as SocketAuth
    const appSocket = socket as AppSocket
    if (auth?.token) {
      if (auth.role === 'host') {
        const session = store.findByHostToken(auth.token)
        if (session) {
          appSocket.data.roomCode = session.state.roomCode
          // The host watching one player's screen (e.g. a bot's): that player's view, read only.
          if (typeof auth.watch === 'string' && session.getPlayer(auth.watch)) {
            appSocket.data.role = 'watcher'
            appSocket.data.watchId = auth.watch
          } else {
            appSocket.data.role = 'host'
          }
        }
      } else {
        const found = store.findByPlayerToken(auth.token)
        if (found) {
          appSocket.data.role = 'player'
          appSocket.data.roomCode = found.session.state.roomCode
          appSocket.data.playerId = found.playerId
        }
      }
    }
    next()
  })

  io.on('connection', (rawSocket) => {
    const socket = rawSocket as AppSocket
    traceConnection(socket) // logging only: see connLog.ts

    // Resumed identity: rejoin room, flip connected, resend state
    if (socket.data.roomCode) {
      const session = store.get(socket.data.roomCode)
      if (session) {
        broadcaster.join(socket, session)
        if (socket.data.playerId) {
          const player = session.getPlayer(socket.data.playerId)
          if (player) player.connected = true
        }
        traceResume(socket, session)
        // This socket needs its state now; the rest of the room only needs to learn that
        // the dot went green, which can ride the next coalesced flush.
        broadcaster.sync(socket, session)
        broadcaster.schedule(session)
      }
    }

    socket.on('host:createSession', ({ hostKey, capMode, seed }, ack) => {
      try {
        if (hostKey !== HOST_KEY) throw new GameError('BAD_KEY', 'Wrong host key.')
        const session = store.create(capMode, seed ?? SEED)
        socket.data.role = 'host'
        socket.data.roomCode = session.state.roomCode
        broadcaster.join(socket, session)
        ack({ ok: true, roomCode: session.state.roomCode, hostToken: session.hostToken })
        broadcaster.sync(socket, session)
      } catch (error) {
        fail(ack, error)
      }
    })

    socket.on('host:setCapMode', ({ mode }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        s.setCapMode(mode)
        // RL agents follow the room: removed in the lobby, re-seated on another model between years.
        agents.reconcile(s)
      }))
    socket.on('host:updateSettings', (settings, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.updateSettings(settings)))
    socket.on('host:announceSubsidy', ({ rounds }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (!rounds) s.cancelSubsidy()
        else s.announceSubsidy(Number(rounds))
      }))
    socket.on('host:announceTech', ({ cap, label, cancel }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (cancel) s.cancelTech()
        else s.announceTech({ cap: cap === undefined ? undefined : Number(cap), label })
      }))
    socket.on('host:announceEnergyCrisis', ({ rounds }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (!rounds) s.cancelEnergyCrisis()
        else s.announceEnergyCrisis(Number(rounds))
      }))
    socket.on('host:announceRateCut', ({ cancel }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (cancel) s.cancelRateCut()
        else s.announceRateCut()
      }))
    socket.on('host:announceNuclear', ({ cancel }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (cancel) s.cancelNuclear()
        else s.announceNuclear()
      }))
    socket.on('host:announceFreeCut', ({ cancel }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        if (cancel) s.cancelFreeCut()
        else s.announceFreeCut()
      }))
    socket.on('host:openReferendum', ({ frac, chatSeconds, voteSeconds }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        const num = (x: unknown) => (x === undefined || x === null ? undefined : Number(x))
        s.openReferendum({ frac: num(frac), chatSeconds: num(chatSeconds), voteSeconds: num(voteSeconds) })
      }))
    socket.on('host:referendumChat', ({ text }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.postChat('host', String(text ?? ''))))
    socket.on('host:startYear', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.startYear()))
    socket.on('host:closeCapStage', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.closeCapStage()))
    socket.on('host:openTrade', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        s.openTrade()
        // The class first sees what its bids won; bots and agents wait until it is over.
        s.auctionResultUntil = s.usesAuction ? Date.now() + AUCTION_RESULT_MS : null
      }))
    socket.on('host:closeTrade', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        // RL agents take the abatement decision they would otherwise have reached only after their
        // last trade slot — the host may close the market before that.
        agents.finishWindow(s)
        s.closeTrade()
      }))
    socket.on('host:advanceYear', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.advanceYear()))
    socket.on('host:endGame', (_p, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.endGame()))
    // Only the host acts on the screening list: penalise (take back credits above the cap and
    // release them to the market) or clear.
    socket.on('host:screeningPenalize', ({ playerId }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        s.screeningPenalize(String(playerId))
      }))
    socket.on('host:screeningClear', ({ playerId }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.screeningClear(String(playerId))))
    socket.on('host:kickPlayer', ({ playerId }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.kickPlayer(playerId)))
    socket.on('host:addBots', ({ botType, count }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        const n = Math.max(1, Math.min(20, Math.floor(Number(count) || 1)))
        for (let i = 0; i < n; i++) s.addBot(botType)
      }))
    socket.on('host:removeBot', ({ playerId }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => s.removeBot(playerId)))
    socket.on('host:addAgents', ({ model, count, industry }, ack) =>
      hostAction(broadcaster, socket, ack, (s) => {
        agents.add(s, String(model), Number(count) || 1, industry)
      }))

    socket.on('player:join', ({ roomCode, name, industry }, ack) => {
      try {
        const session = store.get(roomCode ?? '')
        if (!session) throw new GameError('NO_ROOM', 'Room not found. Check the code.')
        const { player, token } = session.addPlayer(name ?? '', industry)
        socket.data.role = 'player'
        socket.data.roomCode = session.state.roomCode
        socket.data.playerId = player.id
        broadcaster.join(socket, session)
        ack({
          ok: true,
          playerId: player.id,
          token,
          profile: { industry: player.industry, emissions: player.emissions },
        })
        // The joiner gets state immediately; everyone else learns about the new roster row
        // on the next coalesced flush. A join used to cost a full fan-out per arrival,
        // which is what made a 100-student lobby the worst moment in the game.
        broadcaster.sync(socket, session)
        broadcaster.schedule(session)
      } catch (error) {
        fail(ack, error)
      }
    })

    const playerAction = (
      ack: Ack,
      action: (session: Session, playerId: string) => void,
    ) => {
      try {
        const session = socket.data.roomCode ? store.get(socket.data.roomCode) : undefined
        if (!session || !socket.data.playerId) {
          throw new GameError('NOT_JOINED', 'You are not in a session.')
        }
        action(session, socket.data.playerId)
        ack({ ok: true })
        // Coalesced: during trade this is the highest-frequency path in the game.
        broadcaster.schedule(session)
      } catch (error) {
        fail(ack, error)
      }
    }

    // One step ({ qty, price }) or a sweep ({ steps: [{ qty, price }, …] }).
    socket.on('player:submitBid', ({ qty, price, steps }, ack) =>
      playerAction(ack, (s, pid) =>
        Array.isArray(steps) ? s.submitSweep(pid, steps) : s.submitBid(pid, Number(qty), Number(price))))
    socket.on('player:setBorrow', ({ on }, ack) =>
      playerAction(ack, (s, pid) => s.setBorrowOptIn(pid, on === true)))
    socket.on('player:placeOrder', ({ side, qty, price }, ack) =>
      playerAction(ack, (s, pid) => s.placeOrder(pid, side, Number(qty), Number(price))))
    socket.on('player:cancelOrder', ({ orderId }, ack) =>
      playerAction(ack, (s, pid) => s.cancelOrder(pid, String(orderId))))
    socket.on('player:abate', ({ fraction }, ack) =>
      playerAction(ack, (s, pid) => s.setAbatement(pid, Number(fraction))))
    // The referendum: everyone should see a line or a vote at once, not on the next coalesced flush.
    socket.on('player:chat', ({ text }, ack) =>
      playerAction(ack, (s, pid) => {
        s.postChat(pid, String(text ?? ''))
        broadcaster.flushNow(s)
      }))
    socket.on('player:vote', ({ choice }, ack) =>
      playerAction(ack, (s, pid) => s.castVote(pid, choice)))

    socket.on('disconnect', (reason) => {
      traceDrop(socket, reason, socket.data.roomCode ? store.get(socket.data.roomCode) : undefined)
      broadcaster.leave(socket)
      if (!socket.data.roomCode || !socket.data.playerId) return
      const session = store.get(socket.data.roomCode)
      const player = session?.getPlayer(socket.data.playerId)
      if (session && player) {
        player.connected = false
        broadcaster.schedule(session)
      }
    })
  })

  return broadcaster
}
