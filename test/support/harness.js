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
// The drives a service case reaches a state through, rather than building the state
// itself (#1076), are beside them: `followATransfer` for a followed move,
// `theBackendSendsItsJoin` for a body that answers, and
// `theCompositionRootPointsTheLeg` for a dial the composition root makes. A service
// case that calls `warmABody` or `backendLeg.setTarget` directly is standing in
// for the service, and test/tooling/service-mechanism-calls.test.js refuses it.
//
// Two `fakeClock` names stay local: `test/driver/parity.test.js` and
// `test/driver/skin.test.js` call a step counter by that name, which is not this
// clock. Everything else that built a core on the fake legs calls makeCore here,
// `test/service/transfer.test.js` included: the `reconnect_due` listener it used
// to register itself is this rig's, and start() emits only 'start'.
import assert from 'node:assert/strict'

import { createMonoplayer, loadConfig } from '../../src/service/monoplayer.js'
import { dialIntent } from '../../src/service/control.js'
import { pickSlug } from '../../src/core/picker.js'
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
  let intervals = []
  return {
    now: () => now,
    setTimeout (fn, ms) {
      const timer = { fn, fires: now + ms }
      timers.push(timer)
      return timer
    },
    clearTimeout (timer) { timers = timers.filter(t => t !== timer) },
    setInterval (fn, ms) {
      const timer = { fn, every: ms, fires: now + ms }
      intervals.push(timer)
      return timer
    },
    clearInterval (timer) { intervals = intervals.filter(t => t !== timer) },
    tick (ms) {
      now += ms
      const due = timers.filter(t => t.fires <= now)
      timers = timers.filter(t => t.fires > now)
      for (const t of due) t.fn()
      for (const timer of intervals) {
        while (timer.fires <= now) {
          timer.fires += timer.every
          timer.fn()
        }
      }
    },
    get pending () { return timers.length + intervals.length }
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

// #1076: the backend itself, sending the frames that leave a body warm. A service case puts a
// body in that state through this and not through `warmABody` directly. The frames are the
// server's to send, and a case that delivers them bare reads as standing in for nothing. The
// name says who sends, so the substitution is written down at the call.
// test/tooling/service-mechanism-calls.test.js refuses the bare fixture call.
//
// The leg, where `theCompositionRootPointsTheLeg` below takes the rig. A case that holds one
// body's leg and no session is the common shape here. The argument is the one `warmABody`
// takes, so moving a case behind the wrapper is a rename and nothing else.
export function theBackendSendsItsJoin (backendLeg, body) {
  warmABody(backendLeg, body)
}

// #1076: the composition root pointing the leg at the server the next dial goes to. That is
// `backend.setTarget` in src/service/start-live.js, from `createReconnectHandler`. A service
// case that needs a leg on a server the core did not name calls this, so a reader sees that the
// dial is the service's.
//
// The intent is the caller's, and it has no default: a dial that follows a move asks the target
// for the transfer handshake, and a dial that does not is a fresh login. A case that omits it
// would be answered a login the moved server refuses, which is the shape this wrapper exists to
// keep visible. `dialIntent` in src/service/control.js decides the pair from the address.
//
// The target a followed move re-points to is the one the core named. That is why the drive for
// a move is `followATransfer` and not this.
export function theCompositionRootPointsTheLeg (rig, target, { transfer } = {}) {
  assert.equal(typeof transfer, 'boolean',
    'the intent is the dial\'s: say whether it follows a move, because the handshake differs')
  rig.backendLeg.setTarget(target, dialIntent({ transfer, target, base: rig.core.config.backend }))
}

// #1076: a followed transfer, driven the way the service drives one. The frame is the
// backend's, the decision is the core's, the join is the target's, and the re-point and the dial
// stand in for the composition root's handler. A case reaches the post-transfer state through
// this, and so reaches the state the lane reaches. The target it re-points to is the one the
// core named in `reconnect_due`, and the assertion below says so. A case that points the leg
// itself can build a move the core never decided. That is the bug this drive exists for.
//
// It enters where the composition root acts, and not where the handler begins. The handler is
// `createReconnectHandler` in src/service/start-live.js, and a case run through this drive does
// not run three of its steps: `core.session.backendConnecting({ initial: false })`,
// `follow.onDue({ target })`, and `settleWarm`, which waits on the cache with the lane's
// force-warm fallback. A drive that abbreviated the settlement would settle a target the lane
// would refuse, so this one stops at the warm the join makes. A case about a suppressed target
// or about the settlement is a case about readiness and not about a move.
//
// `body` is `warmABody`'s options, for a target whose join the case reads a field of.
export async function followATransfer (rig, target, body) {
  const followed = rig.core.metrics.transfersFollowed
  const announcedBefore = rig.events.length
  const moved = { host: target.host, port: target.port }
  rig.backendLeg.deliver({
    state: 'play',
    name: 'transfer',
    buffer: Buffer.from('transfer'),
    data: moved
  })
  assert.equal(rig.core.metrics.transfersFollowed, followed + 1,
    'the core did not follow the transfer this case delivered, so it decided nothing to drive')

  // The move ends the leg, and a real socket then reports its close. The fake's `end()` reports
  // nothing, so the drive says it, and the core takes its claim dial record with it (#1085).
  rig.backendLeg.deliverEnd({ reason: 'backend_transfer' })

  // The reconnect is the move: the timer the fault armed is what carries the target out to the
  // adapter. A move on a body somebody claims arms that retry, and the core announces the target
  // on it. A move on a body nobody claims arms none (#261): the session goes down and this lane
  // dials nothing of its own. The drive points the leg either way, because a transfer leaves its
  // target as the address the body comes back on, and a case that reads the down state says so at
  // its own call.
  rig.clock.tick(rig.core.config.reconnect.delayMs)
  const announcedSince = rig.events.length - announcedBefore
  assert.ok(announcedSince === 0 || announcedSince === 1,
    'a move arms one retry or none, so a case that left another retry armed is not the state this drive builds')
  const announced = announcedSince === 1 ? rig.events.at(-1) : null
  if (announced !== null) {
    assert.deepEqual(announced.target, moved, 'the reconnect the core armed names the server the move went to')
  }
  const dialled = announced === null ? moved : announced.target

  theCompositionRootPointsTheLeg(rig, dialled, { transfer: true })
  await rig.backendLeg.connect()
  assert.deepEqual(rig.backendLeg.target, dialled,
    'the leg is pointed at the server the core named, and not at one the case chose')

  theBackendSendsItsJoin(rig.backendLeg, body)
  // The body, not just the warmth: a leg nobody re-pointed warms the body the lane left, and
  // every other assertion here passes on that (#1076).
  assert.equal(rig.core.cache, rig.core.bodies.get(pickSlug(moved.host + ':' + moved.port)),
    'the join landed in the moved body\'s cache, and not in the body the lane left')
  assert.equal(rig.core.cache.warm, true, 'the target\'s join warmed the body the lane moved to')
  assert.equal(rig.core.session.state, 'warm', 'and the session is on that body')
  // The follow event, for a case that reads the target the lane dials off it.
  return announced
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
