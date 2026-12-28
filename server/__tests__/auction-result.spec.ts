import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import { io as connectClient, type Socket as ClientSocket } from 'socket.io-client'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CapMode, HostSnapshot, PlayerSnapshot } from '../../shared/types'
import { BotManager } from '../bots/BotManager'
import type { IO } from '../broadcaster'
import { AUCTION_RESULT_MS, HOST_KEY } from '../config'
import { SessionStore } from '../session'
import { registerSockets, store } from '../sockets'
import { hostSnapshot, playerSnapshot } from '../views'

/**
 * When the market opens after an auction, every student first sees what the bid won, for
 * AUCTION_RESULT_MS, and the bots and RL agents wait for as long. (The agents' side is in
 * rl-agents.spec.ts, with their clock.)
 */
describe('the auction result on screen', () => {
  function openMarket(mode: CapMode) {
    const rooms = new SessionStore()
    const s = rooms.create(mode, 4)
    s.addPlayer('Alice', 'Heavy Materials')
    for (let i = 0; i < 4; i++) s.addBot('compliance')
    s.addBot('marketMaker')
    const bots = new BotManager(rooms, { schedule: () => {}, forget: () => {} })
    s.startYear()
    bots.tick(0)
    s.closeCapStage()
    s.openTrade()
    const orders = () => s.currentYearRecord()!.orders.length
    return { s, bots, orders }
  }

  it('keeps the bots out of the market until it is over', () => {
    const { s, bots, orders } = openMarket('hybrid')
    s.auctionResultUntil = 7_000
    for (const now of [0, 2_500, 5_000, 6_999]) bots.tick(now)
    expect(orders()).toBe(0)
    bots.tick(7_000)
    expect(orders()).toBeGreaterThan(0)
  })

  it('never holds a session nobody set it on: the simulator and training', () => {
    const { s, bots, orders } = openMarket('hybrid')
    expect(s.auctionResultUntil).toBeNull()
    bots.tick(0)
    expect(orders()).toBeGreaterThan(0)
  })

  it('tells both screens how long is left, and only while the market is open', () => {
    const { s } = openMarket('hybrid')
    expect(playerSnapshot(s, 'P1').auctionResultMs).toBeNull()
    s.auctionResultUntil = Date.now() + 5_000
    for (const ms of [playerSnapshot(s, 'P1').auctionResultMs, hostSnapshot(s).auctionResultMs]) {
      expect(ms).toBeGreaterThan(4_000)
      expect(ms).toBeLessThanOrEqual(5_000)
    }
    expect(s.auctionResultMs(s.auctionResultUntil)).toBeNull()
    s.closeTrade()
    expect(s.auctionResultMs()).toBeNull()
  })

  describe('over the socket', () => {
    const httpServer = createServer()
    const io: IO = new Server(httpServer)
    const clients: ClientSocket[] = []
    let url = ''
    beforeAll(async () => {
      registerSockets(io)
      await new Promise<void>((r) => httpServer.listen(0, r))
      url = `http://localhost:${(httpServer.address() as AddressInfo).port}`
    })
    afterAll(async () => {
      for (const c of clients) c.close()
      await new Promise<void>((r) => io.close(() => r()))
    })
    const request = (c: ClientSocket, event: string, payload: object = {}) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      new Promise<any>((r) => c.emit(event, payload, r))

    async function hostOpens(capMode: CapMode) {
      const host = connectClient(url, { transports: ['websocket'] })
      clients.push(host)
      let snap: HostSnapshot | null = null
      host.on('session:snapshot', (x: HostSnapshot | PlayerSnapshot) => {
        if (x.role === 'host') snap = x
      })
      const { roomCode } = await request(host, 'host:createSession', { hostKey: HOST_KEY, capMode })
      store.get(roomCode)!.addPlayer('Alice', 'Transport')
      for (const event of ['host:startYear', 'host:closeCapStage', 'host:openTrade']) {
        expect(await request(host, event)).toMatchObject({ ok: true })
      }
      await new Promise((r) => setTimeout(r, 50))
      return { session: store.get(roomCode)!, snap: snap as HostSnapshot | null }
    }

    it('starts when the host opens the market in a mode with an auction', async () => {
      const { session, snap } = await hostOpens('auctioning')
      expect(AUCTION_RESULT_MS).toBe(7_000)
      expect(session.auctionResultMs()).toBeGreaterThan(5_000)
      expect(snap!.auctionResultMs).toBeGreaterThan(5_000)
    })

    it('does not start where there was no auction', async () => {
      const { session, snap } = await hostOpens('grandfathering')
      expect(session.auctionResultMs()).toBeNull()
      expect(snap!.auctionResultMs).toBeNull()
    })
  })
})
