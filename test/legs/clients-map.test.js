// #1121: the front leg's clients map must forget a connection when its socket ends.
//
// Seam: real protocol clients at a listening front leg. The first three cases use the
// offline leg that test/legs/picker-click-routing.test.js and
// test/legs/picker-ends.test.js drive. The last case uses the live leg with the fake
// sessionserver. The leg's own clientCount reading reports its map's size. Its log
// reports frontClientEnd once the end handler has run. No internal map is inspected.
//
// The reconnect case opens the second connection while the first is still live. The
// new loginStart lands before the old end and both keys sit in the map together. The
// delete is keyed by the Client object, so the old end removes only its own entry. The
// late-dial case holds a claim dial pending while its picker client ends. It resolves
// the dial afterwards, so deleting the entry must still leave the ended fact readable
// by settleClaimedBody. The late-session case holds the online hasJoined reply until
// the socket ends. The guard before login then leaves no entry and serves no picker.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import mc from 'minecraft-protocol'

import { createLiveFrontLeg, createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { buildCustomClickAction } from '../../src/core/dialog-codec.js'
import { verbIdFor } from '../../src/core/picker.js'
import { withSessionserver } from '../support/sessionserver.js'
import { settleUntil } from '../support/settle.js'

const VERSION = '26.2'
const NAME = 'Probe'
const SERVER = 'sky:25565'
const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const BASELINE = readConfigurationBaseline()

function records (lines, event) {
  return lines.filter(line => line.event === event).map(line => line.fields)
}

// One picker lane, a connector for real clients, and teardown that destroys every socket
// before closing the leg. The dial answer is a caller's, so the late-dial case can hold
// it until after the client's socket is gone.
async function withLane (run, { connectClaimedBody = () => ({ connected: true, warm: true }) } = {}) {
  assert.notEqual(BASELINE, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const lines = []
  const bots = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: BASELINE,
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: SERVER }] }),
    getSnapshotConfig: () => BASELINE.replayFrames,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setConnectClaimedBody(connectClaimedBody)
    const connect = () => {
      const bot = mc.createClient({
        host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
      })
      // A destroyed socket can emit an error on some transports, so the listener keeps
      // teardown from failing the run as an unhandled event.
      bot.on('error', () => {})
      bots.push(bot)
      return bot
    }
    return await run({ leg, lines, connect })
  } finally {
    for (const bot of bots) {
      try { bot.socket?.destroy() } catch { /* the client was already gone */ }
    }
    await leg.close()
  }
}

test('#1121 the clients map returns to its pre-connection size after a connection ends', async () => {
  await withLane(async ({ leg, lines, connect }) => {
    const before = leg.clientCount
    assert.equal(before, 0, 'a fresh lane holds no connection')
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog at the client', 15_000)
    assert.equal(leg.clientCount, before + 1, 'an open connection is one entry in the map')

    bot.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the end handler for the client', 15_000)
    assert.equal(leg.clientCount, before, 'the ended connection left no entry in the map')
  })
})

test('#1121 a reconnect interleaves end and loginStart and only the new connection remains', async () => {
  await withLane(async ({ leg, lines, connect }) => {
    const before = leg.clientCount
    const first = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog at the first client', 15_000)
    assert.equal(leg.clientCount, before + 1, 'the first connection is one entry')

    // The second login starts while the first connection is still open, so the new
    // loginStart and the old end interleave and both keys sit in the map together.
    const second = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 2, 'the picker dialog at the second client', 15_000)
    assert.equal(leg.clientCount, before + 2, 'both connections hold an entry while both are open')

    first.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the end handler for the first client', 15_000)
    assert.equal(leg.clientCount, before + 1, 'the old end removed only its own entry, leaving the new connection')

    second.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 2, 'the end handler for the second client', 15_000)
    assert.equal(leg.clientCount, before, 'the reconnected client left no entry either')
  })
})

test('#1121 a claim dial that resolves after its client ends lands nothing and leaves no entry', async () => {
  let resolveDial
  const dial = new Promise(resolve => { resolveDial = resolve })
  await withLane(async ({ leg, lines, connect }) => {
    const before = leg.clientCount
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog at the client', 15_000)
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('claim', SERVER) }))
    await settleUntil(() => records(lines, 'pickerClaimLanding').length === 1, 'the claim to start dialling', 15_000)

    bot.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the end handler for the dialling client', 15_000)
    assert.equal(leg.clientCount, before, 'the ended client left the map while its dial was pending')
    const released = records(lines, 'pickerClaimReleased')
    assert.equal(released.length, 1, 'the claim was released with the connection')
    assert.equal(released[0].server, SERVER, 'and the line names the server the claim held')
    assert.deepEqual(leg.claims, [], 'the claim board holds nothing after the end')

    resolveDial({ connected: true, warm: true })
    await settleUntil(() => records(lines, 'pickerClaimAbandoned').length === 1, 'the late dial to see the connection ended', 15_000)
    assert.equal(records(lines, 'pickerClaimRestored').length, 0, 'a dial that resolved after end restores nothing')
    assert.equal(leg.metrics.claimLanded, 0, 'and lands nothing')
    assert.deepEqual(leg.channels, [], 'no channel opens on the closed client')
    assert.equal(leg.clientCount, before, 'and the map stays at its pre-connection size')
  }, { connectClaimedBody: () => dial })
})

test('#1121 an online session reply after the socket ends allocates no entry and serves no picker', async () => {
  let releaseSession = null
  const heldAnswer = callback => {
    releaseSession = () => callback(null, { id: PLAYER.replace(/-/g, ''), name: NAME })
  }
  await withSessionserver(heldAnswer, async () => {
    const lines = []
    const leg = createLiveFrontLeg({
      host: '127.0.0.1',
      port: 0,
      version: VERSION,
      attachWhitelistFile: path.join(os.tmpdir(), 'monoplayer-1121-nobody.json'),
      configurationBaseline: BASELINE,
      pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: SERVER }] }),
      getSnapshotConfig: () => BASELINE.replayFrames,
      wireMode: 'off',
      log: (event, fields) => lines.push({ event, fields })
    })
    let bot = null
    try {
      const { port } = await leg.listen()
      leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
      bot = mc.createClient({
        host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
      })
      bot.on('error', () => {})
      await settleUntil(() => releaseSession !== null, 'the sessionserver to hold the login reply', 15_000)

      bot.socket.destroy()
      await settleUntil(() => leg.preAuthStats().inWindow === 0, 'the ended socket to leave the pre-auth window', 15_000)
      releaseSession()

      assert.equal(leg.clientCount, 0, 'the late session reply left no clients entry')
      assert.equal(records(lines, 'pickerServed').length, 0, 'no picker was served to the ended socket')
      assert.equal(records(lines, 'frontLoginReview').length, 0, 'and the ended login was not reviewed')
      assert.equal(leg.metrics.allowed, 0, 'and no login was allowed')
    } finally {
      try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
      await leg.close()
    }
  })
})
