// The fake-integration rig: a core wired to both fake legs, a clock the test
// drives, and the events the core emits. A test states the one thing it changes
// and inherits the rest (#104).
//
// Not a test file. `mise run test` runs `test/*/*.test.js`, so nothing here
// runs on its own. `test/support/` is in the mise glob only because
// test/tooling/mise-tasks.test.js requires every directory under test/ to be
// listed; a `test()` in this file would not run either.
//
// The fixtures the fake-integration tests share are here too, beside makeCore: a
// core with a warm cache (`warmACore`), a body with its join cached
// (`warmABody`), that body landed (`landABody`), and the backend's own skin frame
// (`deliverPlayerInfo`). A test that needs a stream nobody shares still writes it
// itself; `test/core/cache-equivalence.test.js` pins its own prefix on purpose.
//
// Two `fakeClock` names stay local: `test/driver/parity.test.js` and
// `test/driver/skin.test.js` call a step counter by that name, which is not this
// clock. Everything else that built a core on the fake legs calls makeCore here,
// `test/service/transfer.test.js` included: the `reconnect_due` listener it used
// to register itself is this rig's, and start() emits only 'start'.
import assert from 'node:assert/strict'

import { createMonoplayer, loadConfig } from '../../src/service/monoplayer.js'
import { createFakeBackendLeg, createFakeFrontLeg } from '../../src/legs/fake-legs.js'
import { WARM_MARKER } from '../../src/core/state-cache.js'

// The account the fakes treat as the puppet unless the test names another.
const PUPPET = Object.freeze({ username: 'GlowSquidye', uuid: null })

// The player the rig puts on the attach whitelist unless the test adds one.
const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'

// A clock the test drives: no timer fires until tick() moves time, and `pending`
// counts the ones still armed, so a test can assert the core scheduled exactly
// one reconnect and nothing else.
export function fakeClock () {
  let now = 0
  let timers = []
  return {
    now: () => now,
    setTimeout (fn, ms) {
      const timer = { fn, fires: now + ms }
      timers.push(timer)
      return timer
    },
    clearTimeout (timer) { timers = timers.filter(t => t !== timer) },
    tick (ms) {
      now += ms
      const due = timers.filter(t => t.fires <= now)
      timers = timers.filter(t => t.fires > now)
      for (const t of due) t.fn()
    },
    get pending () { return timers.length }
  }
}

// One core, started, on the fake legs. `config` is the document the test
// overrides, resolved by loadConfig the way production resolves it, so a nested
// section the test names keeps the defaults beside it.
//
// `logLines`, when given an array, collects the log the core writes. The sink
// parses each line, because the assertions read fields off it.
//
// The reconnect_due listener is registered before start(): start() emits only
// 'start', so a due reconnect is only ever raised by a later fault.
export function makeCore ({ config = {}, clock = fakeClock(), logLines = null } = {}) {
  const backendLeg = createFakeBackendLeg()
  const frontLeg = createFakeFrontLeg()
  const core = createMonoplayer({
    config: loadConfig({ attachWhitelist: [PLAYER], puppet: PUPPET, ...config }),
    backendLeg,
    frontLeg,
    clock,
    logStream: logLines === null ? null : { write: line => logLines.push(JSON.parse(line)) }
  })
  const events = []
  core.on('reconnect_due', event => events.push(event))
  core.start()
  return { clock, backendLeg, frontLeg, core, events }
}

// The play frames a backend sends before its world is up, ending at the marker the
// cache calls warm. The name is the cache's own export, so a fixture cannot pin a
// marker production no longer warms on. The backend's own position is in the
// prefix and join-synth replaces it with the pose.
const JOIN_PREFIX = Object.freeze([
  { name: 'game_state_change', data: { reason: 13, gameMode: 0 } },
  { name: 'position', data: { teleportId: 9, x: 0.5, y: 1.62, z: 0.5, yaw: 0, pitch: 0 } },
  { name: 'chunk_batch_start', data: {} },
  { name: 'map_chunk', data: { x: 0, z: 0 } },
  { name: WARM_MARKER, data: {} }
])

// One core whose cache holds a body's join: the configuration frames the case needs
// cached, then the play prefix above. Nothing is attached, which is what makes an
// attach afterwards have a replay to compare.
//
// `configuration: []` is a case that delivered its own configuration frames, a gate
// or a dialog it holds across the warm, and needs the play prefix alone: this
// fixture then delivers no configuration at all.
//
// `viewDistance` is the chunk cap the backend advertises on its login frame, and
// null is a backend that advertises none: a case reads the cap it sets here.
export function warmACore ({ backendLeg, core }, { configuration = ['registry_data'], viewDistance = 10 } = {}) {
  for (const name of configuration) backendLeg.deliver({ state: 'configuration', name, data: {} })
  const login = viewDistance === null ? { entityId: 42 } : { entityId: 42, viewDistance }
  backendLeg.deliver({ state: 'play', name: 'login', data: login })
  for (const frame of JOIN_PREFIX) backendLeg.deliver({ state: 'play', ...frame })
  assert.equal(core.cache.warm, true, 'the join prefix warmed the cache')
}

// A body the core can release a client on: its configuration is cached, its play
// login has landed, and its warm marker has been seen. That is the same pair of
// conditions an ordinary warm attach reads, so a claim and a spectator are driven
// by the fixture their own landing waits on.
//
// `pose` is the position frame the body's puppet is at, which a spectator is
// handed when it lands. A case that names no pose gets a body that never moved;
// `landABody` passes `LANDED_BODY`, because a body a client lands on has stood
// somewhere.
export function warmABody (backendLeg, {
  config = ['registry_data'],
  play = ['login'],
  pose = null,
  marker = true,
  chunks = []
} = {}) {
  for (const name of config) {
    backendLeg.deliver({ state: 'configuration', name, buffer: Buffer.from('config:' + name) })
  }
  for (const name of play) {
    backendLeg.deliver({ state: 'play', name, buffer: Buffer.from('play:' + name), data: { entityId: 42 } })
  }
  if (pose !== null) {
    backendLeg.deliver({ state: 'play', name: 'position', buffer: Buffer.from('play:position'), data: pose })
  }
  // A chunk entry is one set, or a set and the unload that cancels it. The unload
  // carries chunkX/chunkZ, which is how the wire decodes it.
  for (const { x, z, unload = false } of chunks) {
    const name = unload ? 'unload_chunk' : 'map_chunk'
    const data = unload ? { chunkX: x, chunkZ: z } : { x, z }
    backendLeg.deliver({ state: 'play', name, buffer: Buffer.from(name + ':' + x + ',' + z), data })
  }
  if (marker) {
    backendLeg.deliver({ state: 'play', name: WARM_MARKER, buffer: Buffer.from('marker'), data: {} })
  }
}

// The body a claim or a spectator lands on has the puppet standing somewhere, and
// the replay a landing writes carries that pose. A case that lands a body with no
// pose says `{ pose: null }`.
export const LANDED_BODY = Object.freeze({ pose: { x: 1, y: 2, z: 3 } })

// The claim's body, landed: the dial, the body's join, and the wait's answer. The
// claim is the caller's, because the body a case dials is the case's fixture and
// not this one's.
export async function landABody (rig, claimed, body = LANDED_BODY) {
  const dial = rig.core.connectClaimedBody(claimed)
  await Promise.resolve()
  warmABody(rig.backendLeg, body)
  rig.clock.tick(50)
  const landed = await dial
  assert.equal(landed.connected, true, 'the fixture body lands')
  return landed
}

// The skin the backend sends for the puppet. Every case that reads a skin frame
// carries this value, because the frame under test is a copy of it.
const TEXTURES = Object.freeze({ name: 'textures', value: 'dGV4dHVyZXM=', signature: 'c2lnbmF0dXJl' })
const PUPPET_UUID = 'ea45ba2e-f47d-43ee-9604-b20af90be1f1'

// One `add_player` entry naming the puppet, carrying `properties`. A case that
// sends a stranger's skin or a re-signed property says so with its own entry.
export const puppetEntry = (properties = [TEXTURES]) => ({
  uuid: PUPPET_UUID,
  player: { name: 'Wiriaw', properties }
})

// The backend's own frame for a player's skin, exactly as Paper sends it: the
// entries the case names, or the puppet's own.
export function deliverPlayerInfo ({ backendLeg }, entries = [puppetEntry()]) {
  backendLeg.deliver({
    state: 'play',
    name: 'player_info',
    buffer: Buffer.from('player_info'),
    data: {
      action: { _value: 14, add_player: true, update_listed: true },
      data: entries
    }
  })
}
