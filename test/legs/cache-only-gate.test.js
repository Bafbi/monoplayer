// #1138: the front leg's last-write gate, and the frames whose row says `relay: false`.
//
// `mayCrossToFront` refused `BLOCK` only, so `login` and `chunk_batch_start` passed the leg's
// independent backstop, and the router was the only thing withholding them: it caches a
// `cache_only` frame and returns. The leg cannot refuse them outright, because the same
// frames are written again as a replay to an attaching client, and the replay goes through
// the same `writeRawTo`. That is the leg's only raw writer (#602).
//
// So the write says which it is. The marker is set at the one place a replay is written
// (`writeSynthFrame`, src/service/monoplayer.js), and that comment lists the origins: some
// of them are started where this leg is not on the stack, so a window could not cover them.
//
// Seams: `mayCrossToFront` for the predicate itself, and one offline lane with one real
// protocol client, so the two writes are made against one socket, in play, in the order
// this ticket is about.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { PLAY_CACHE_ONLY, mayCrossToFront } from '../../src/core/clientbound-policy.js'
import { callSpans, functionBody } from '../support/source-scan.js'
import { settleUntil } from '../support/settle.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVICE = path.join(ROOT, 'src', 'service', 'monoplayer.js')

const VERSION = '26.2'
const NAME = 'Probe'
const BODY = 'sky:25565'

const count = (source, literal) => source.split(literal).length - 1

// The meta the core builds for one replayed play frame, read off the function that builds
// it rather than copied here, so the two writes this ticket pairs are the leg's answer to
// the meta the replay really sends.
function replayMeta () {
  const body = functionBody(fs.readFileSync(SERVICE, 'utf8'), 'writeSynthFrame')
  const calls = callSpans(body, 'writeRaw')
  assert.equal(calls.length, 1, 'writeSynthFrame writes through the leg\'s one raw writer, once')
  return calls[0].args[1]
}

const marksReplay = meta => /replay:\s*true/.test(meta)

// The wire bytes of one play frame, built by the same serializer the client reads them
// with. `chunk_batch_start` carries no fields, so the client that receives it in the replay
// below parses it as the frame it is.
function frameBytes (name, params = {}) {
  const serializer = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })
  return serializer.createPacketBuffer({ name, params })
}

// One offline lane, one real client landed as a spectator of one body: a socket in play,
// which is the state both writes need. The rig is test/legs/closing-socket.test.js's.
async function withLane (run) {
  const baseline = readConfigurationBaseline()
  assert.notEqual(baseline, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const lines = []
  const dialogs = []
  const received = []
  const clientErrors = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: baseline,
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: BODY }] }),
    getSnapshotConfig: () => baseline.replayFrames,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  let bot = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setSpectateBody(({ body }) => ({ watching: true, body }))
    leg.setSpectatorAttach(() => ({ watching: true }))
    leg.setConnectClaimedBody(() => ({ connected: true, warm: true }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    bot.on('show_dialog', () => dialogs.push(true))
    bot.on('chunk_batch_start', packet => received.push(packet))
    await settleUntil(
      () => leg.metrics.allowed === 1 && dialogs.length === 1,
      'the picker dialog at the client',
      15_000
    )

    const landing = leg.spectate({ username: NAME, body: BODY, server: BODY })
    assert.equal(landing.watching, true, 'the body lands the client it named: ' + JSON.stringify(landing))
    await settleUntil(
      () => leg.channels.length === 1 && leg.metrics.spectatorJoins === 1,
      'the channel the landing opened, in play',
      15_000
    )
    assert.deepEqual(clientErrors, [], 'the landing wrote no frame the client could not read')

    return await run({ leg, lines, received, clientErrors })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

// The predicate, on its own: a replay is the only write that carries a `cache_only` frame,
// and it changes the answer for nothing else.
test('#1138 mayCrossToFront refuses a cache_only frame unless the write says it is a replay', () => {
  for (const name of PLAY_CACHE_ONLY) {
    assert.equal(mayCrossToFront('play', name), false, name + ' is never relayed live')
    assert.equal(mayCrossToFront('play', name, { fromReplay: true }), true, name + ' still crosses as a replay')
    assert.equal(mayCrossToFront('play', name, { fromReplay: false }), false, name + ' is refused when the write is not a replay')
  }

  // The replay is not a hole in the other rules: a blocked frame never crosses, a
  // per-leg frame is not the leg's to write for the body, and chat keeps its mode.
  assert.equal(mayCrossToFront('play', 'kick_disconnect', { fromReplay: true }), false,
    'a blocked frame does not cross because a replay carried it')
  assert.equal(mayCrossToFront('play', 'player_chat', { fromReplay: true, chat: 'off' }), false,
    'the chat mode still decides')
  assert.equal(mayCrossToFront('play', 'map_chunk'), true, 'an ordinary state frame crosses either way')
  assert.equal(mayCrossToFront('play', 'map_chunk', { fromReplay: true }), true)
  assert.equal(mayCrossToFront('configuration', 'registry_data'), true,
    'no configuration frame is cache_only, so the replay argument changes nothing there')
})

// The ticket's test: one socket, the same frame, refused live and delivered in a replay.
// The replay write is made from here, after every leg call-in has returned, because some
// replay origins write from a backend frame handler the leg never sees.
test('#1138 a live cache_only frame is refused and counted, and the same frame in a replay reaches the client', async () => {
  await withLane(async ({ leg, lines, received, clientErrors }) => {
    const buffer = frameBytes('chunk_batch_start')
    const deliveredBefore = leg.channels[0].delivered.frames
    const refusedBefore = leg.metrics.policyRefused
    const mark = lines.length

    // Live: the router caches this and returns. A leg that wrote it would be handing a
    // client a frame whose own row says it is never relayed.
    assert.equal(leg.writeRaw(buffer, { state: 'play', name: 'chunk_batch_start' }), false,
      'the live write of a cache_only frame is refused')
    assert.equal(leg.metrics.policyRefused, refusedBefore + 1, 'and the leg counts the refusal')
    const refused = lines.slice(mark).filter(line => line.event === 'clientboundRefused').map(line => line.fields)
    assert.equal(refused.length, 1, 'and writes it once')
    assert.deepEqual(
      { name: refused[0].name, state: refused[0].state, decision: refused[0].decision },
      { name: 'chunk_batch_start', state: 'play', decision: 'cache_only' },
      'the line names the frame and the decision that refused it'
    )
    assert.equal(leg.channels[0].delivered.frames, deliveredBefore,
      'the channel is told about no frame it did not receive')

    // The replay: the same bytes, the same socket, and no call-in on the stack. The meta
    // is the one the replay writer builds, so a writer that stopped marking its write as a
    // replay fails here, naming the frame the leg refused.
    const replayed = leg.writeRaw(buffer, {
      state: 'play',
      name: 'chunk_batch_start',
      ...(marksReplay(replayMeta()) ? { replay: true } : {})
    })
    assert.equal(replayed, true,
      'chunk_batch_start reached nobody in a replay: the replay writer no longer marks its write as one')
    await settleUntil(() => received.length === 1, 'the replayed frame at the client', 15_000)
    assert.equal(leg.channels[0].delivered.frames, deliveredBefore + 1,
      'and the channel counts the frame it received')
    assert.equal(leg.metrics.policyRefused, refusedBefore + 1, 'the replay is not a second refusal')
    assert.deepEqual(clientErrors, [], 'the client read the frame the replay wrote')
  })
})

// The marker is a call-site obligation, not a property of the leg: one line says a replay
// is being written, and a future replay origin has to say it too. This fails when that
// line leaves `writeSynthFrame`, which is the only writer of a replayed play frame.
test('#1138 the replay marker is set where a replay is written, and only there', () => {
  assert.ok(marksReplay(replayMeta()),
    'writeSynthFrame marks its write as a replay, which is what the leg\'s gate reads')
  const marked = callSpans(fs.readFileSync(SERVICE, 'utf8'), 'writeRaw')
    .filter(site => marksReplay(site.args[1] ?? ''))
  assert.equal(marked.length, 1,
    'and one write in the service carries it, which is the replay writer\'s. A second is a second answer')
  // And the leg never says it itself: the marker is the caller's fact, so a write inside
  // this file that claimed to be a replay would be a second author of it.
  assert.equal(count(fs.readFileSync(path.join(ROOT, 'src', 'legs', 'live-front.js'), 'utf8'), 'replay: true'), 0,
    'no write in the leg claims to be a replay')
})
