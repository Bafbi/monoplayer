// #1245: the deployed composition hands the front leg's phase callback to the
// body, so a picker connection's phase changes reach the core's own record and
// event. The seam is createServiceLegs + createMonoplayer over an offline front
// and a real protocol client, the way start-live composes them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createServiceLegs } from '../../src/service/start-live.js'
import { createMonoplayer, loadConfig } from '../../src/service/monoplayer.js'
import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { createFakeBackendLeg } from '../../src/legs/fake-legs.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { settleUntil } from '../support/settle.js'

const VERSION = '26.2'
const NAME = 'Probe'
const BASELINE = readConfigurationBaseline()

test('#1245 the service wires front phase changes to the body', async () => {
  assert.notEqual(BASELINE, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const cfg = loadConfig({
    version: VERSION,
    attachWhitelist: [offlineUuid(NAME)],
    offlineLegs: true,
    picker: true,
    puppet: { username: NAME, uuid: offlineUuid(NAME) },
    front: { host: '127.0.0.1', port: 0 },
    backend: { host: '127.0.0.1', port: 25565 }
  })
  const lines = []
  const log = (event, fields) => lines.push({ event, fields })
  let core = null
  const { backend, front } = createServiceLegs({
    cfg,
    resolved: null,
    control: {
      allowedServers: () => ({
        servers: [{ host: '127.0.0.1', port: 25565 }],
        source: 'control',
        file: null,
        reason: null,
        at: null
      })
    },
    configurationBaseline: BASELINE,
    getSnapshotConfig: () => core.cache.snapshot().config,
    isHumanAttached: () => core.attached === true,
    onDialogAnswered: ({ state }) => core.notePuppetDialogAnswer({ state }),
    onPhase: change => core.frontConnectionPhase(change),
    log,
    legs: {
      liveBackend: createFakeBackendLeg,
      liveFront: () => { throw new Error('the offline branch builds the offline front') },
      offlineBackend: createFakeBackendLeg,
      offlineFront: createOfflineFrontLeg
    }
  })
  const phases = []
  core = createMonoplayer({
    config: cfg,
    backendLeg: backend,
    frontLeg: front,
    clock: {
      now: Date.now,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout
    },
    logStream: { write: line => lines.push(JSON.parse(line)) }
  })
  core.on('connection_phase', change => phases.push(change))
  core.start()
  let bot = null
  try {
    const { port } = await front.listen()
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    bot.on('error', () => {})
    await settleUntil(() => phases.some(change => change.event === 'serve_picker' && change.to === 'picker'),
      'the picker phase to reach the body')
    const served = phases.find(change => change.event === 'serve_picker')
    assert.equal(served.from, 'configuring')
    assert.equal(served.username, NAME)
    assert.equal(served.uuid, offlineUuid(NAME))
    assert.ok(lines.some(line => line.event === 'frontConnectionPhase' && line.to === 'picker' &&
      line.transition === 'serve_picker'), 'the body also wrote its phase record')
  } finally {
    try { bot?.socket?.destroy() } catch { /* already gone */ }
    await front.close()
    core.stop()
  }
})
