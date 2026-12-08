// #258: the landing's rules, at the fake-integration seam. The offline loopback
// rung (O58) proves the whole path over real sockets. What is cheap to pin here is
// the part a socket would hide: which dials a claim is allowed to make, and what a
// claim gets when it is not. #260 gave each body its own cache. This file still
// holds one body per session, which is #261's lifetime and #269's delivery.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLAIM_REFUSAL, createClaims } from '../../src/core/claims.js'
import { pickSlug } from '../../src/core/picker.js'
import { CLAIM_WARM_GRACE_MS, CLAIM_WARM_TIMEOUT_MS } from '../../src/service/monoplayer.js'
import { makeCore } from '../support/harness.js'

// The body a claim names, and the address its row carried. The address is a server
// the lane's configured backend is not, so "the claimed body's cache" and "the
// lane's own body" are two different caches.
const CLAIMED_BODY = { body: 'paper_25565', target: { host: '127.0.0.1', port: 25566 } }
// #260: the core keys a body's cache by the server the dial names.
const CLAIMED_SERVER = pickSlug(CLAIMED_BODY.target.host + ':' + CLAIMED_BODY.target.port)

// A body the core can release a client on: its configuration is cached, its play
// login has landed, and its warm marker has been seen. That is the same pair of
// conditions an ordinary warm attach reads.
function warmABody (
  backendLeg,
  { config = ['registry_data'], play = ['login'], marker = true, chunks = [] } = {}
) {
  for (const name of config) {
    backendLeg.deliver({ state: 'configuration', name, buffer: Buffer.from('config:' + name) })
  }
  for (const name of play) {
    backendLeg.deliver({ state: 'play', name, buffer: Buffer.from('play:' + name), data: { entityId: 42 } })
  }
  // A chunk entry is one set, or a set and the unload that cancels it. The unload
  // carries chunkX/chunkZ, which is how the wire decodes it.
  for (const { x, z, unload = false } of chunks) {
    const name = unload ? 'unload_chunk' : 'map_chunk'
    const data = unload ? { chunkX: x, chunkZ: z } : { x, z }
    backendLeg.deliver({ state: 'play', name, buffer: Buffer.from(name + ':' + x + ',' + z), data })
  }
  if (marker) {
    backendLeg.deliver({ state: 'play', name: 'chunk_batch_finished', buffer: Buffer.from('marker'), data: {} })
  }
}

// The claim's body, landed: the dial, the body's join, and the wait's answer.
async function landABody (rig) {
  const dial = rig.core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(rig.backendLeg)
  rig.clock.tick(50)
  const landed = await dial
  assert.equal(landed.connected, true, 'the fixture body lands')
  return landed
}

test('#258 a lane without the picker never lands a claim', async () => {
  const { core } = makeCore()
  const outcome = await core.connectClaimedBody(CLAIMED_BODY)
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'picker_off')
})

test('#258 a claim with no address dials nothing', async () => {
  const { core, backendLeg } = makeCore({ config: { picker: true } })
  const outcome = await core.connectClaimedBody({ body: 'sky' })
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'no_target')
  assert.equal(backendLeg.connected, false, 'a body with no address is never dialled')
  // #260: a cache is created when a body is dialled. A claim that never reaches
  // the leg leaves the registry as it was: the lane's own body.
  assert.equal(core.bodies.get('sky'), null, 'a body that was never dialled has no cache')
  assert.equal(core.bodies.stats().count, 1)
})

test('#258 the claim dials the body it names, and another body after it is refused', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  // The dial is in flight: the leg has the target and the session is booting.
  await Promise.resolve()
  assert.deepEqual(backendLeg.target, CLAIMED_BODY.target)
  assert.equal(backendLeg.dialledTargets().length, 1)
  // The claim is a fresh login: no transfer handshake and no cookies.
  assert.equal(backendLeg.dialledTargets()[0].transfer, false)
  assert.equal(backendLeg.dialledTargets()[0].keepCookies, false)

  warmABody(backendLeg)
  // The wait polls: one tick is what re-reads the cache it is waiting on.
  clock.tick(50)
  const outcome = await dial
  assert.equal(outcome.connected, true)
  assert.equal(outcome.body, CLAIMED_BODY.body)
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
  assert.equal(core.metrics.claimDials, 1)
  assert.equal(core.metrics.claimBodies, 1)
  // #260: the cache the body's frames landed in is that body's. The lane's
  // configured body keeps a cache of its own, and the claim put no frame in it.
  const configured = pickSlug(core.config.backend.host + ':' + core.config.backend.port)
  assert.notEqual(CLAIMED_SERVER, configured, 'the claim dials a server that is not the lane\'s own')
  assert.equal(core.cache, core.bodies.cacheFor(CLAIMED_SERVER), 'the frames are the dialled server\'s body')
  assert.deepEqual([...core.bodies.stats().bodies].sort(), [CLAIMED_SERVER, configured].sort())
  assert.deepEqual(core.bodies.cacheFor(configured).snapshot().prefix, [],
    'the lane\'s own body holds none of the claimed body\'s frames')
  assert.equal(core.bodies.cacheFor(configured).warm, false)

  // One body at a time, because the session holds one backend connection. The
  // second claim is refused with the body this session already serves, and the
  // refusal creates no cache for the body it refused (#260).
  const second = await core.connectClaimedBody({ body: 'sky', target: { host: '127.0.0.1', port: 25566 } })
  assert.equal(second.connected, false)
  assert.equal(second.reason, 'one_body')
  assert.equal(second.body, CLAIMED_BODY.body)
  assert.equal(backendLeg.dialledTargets().length, 1, 'the refused claim dialled nothing')
  assert.equal(core.bodies.get('sky'), null, 'and no second body was given a cache')
  assert.equal(core.cache, core.bodies.cacheFor(CLAIMED_SERVER), 'the serving body\'s cache is unchanged')
})

test('#258 a body that ended before it warmed does not hold the next claim', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  // The first body's connection ends while the claim is still waiting for it.
  const died = core.connectClaimedBody({ body: 'dead', target: { host: '127.0.0.1', port: 1 } })
  await Promise.resolve()
  backendLeg.deliverEnd({ reason: 'refused' })
  clock.tick(CLAIM_WARM_TIMEOUT_MS)
  const dead = await died
  assert.equal(dead.connected, false)
  assert.equal(dead.reason, 'body_not_warm')
  // A second client may claim a different body: nothing is connected, so there is
  // nothing for it to contend with.
  const live = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(backendLeg)
  clock.tick(50)
  const landed = await live
  assert.equal(landed.connected, true)
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
})

test('#258 the same body may be redialled after its session faulted, and another body may not', async () => {
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })
  const first = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(backendLeg)
  clock.tick(50)
  assert.equal((await first).connected, true)
  const bodyCache = core.cache
  assert.equal(bodyCache.warm, true)

  // The body's session faults with nobody attached. #261: a claim is what keeps a
  // body alive, so the claim is recorded on the leg's board before the fault — that
  // is the state this story is about. That body's cache is reset, and the session
  // arms its reconnect. The claim on that body is still the one this session
  // serves. Coming back to it is a redial of the same body and the same cache, not
  // a second one (#260).
  frontLeg.claim(CLAIMED_BODY.body, { name: 'Pilot' })
  backendLeg.deliverEnd({ reason: 'body_fault' })
  assert.equal(core.session.state, 'reconnecting')
  assert.equal(bodyCache.warm, false, 'the fault reset the cache of the body that ended')
  clock.tick(1000)
  assert.equal(core.session.state, 'boot')
  assert.equal(core.claimedBody, CLAIMED_BODY.body)

  const again = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(backendLeg)
  clock.tick(50)
  assert.equal((await again).connected, true)
  assert.equal(core.metrics.claimDials, 2)
  assert.equal(core.cache, bodyCache, 'one body, one cache: a redial does not open a second')
  assert.equal(bodyCache.warm, true, 'and the new join warmed the same cache')
  assert.deepEqual([...core.bodies.stats().bodies].sort(),
    [CLAIMED_SERVER, pickSlug(core.config.backend.host + ':' + core.config.backend.port)].sort(),
    'the redial added no body: the two caches are the lane\'s own body and the claimed one')

  // A different body is still refused, because one session serves one body.
  const other = await core.connectClaimedBody({ body: 'sky', target: { host: '127.0.0.1', port: 25566 } })
  assert.equal(other.connected, false)
  assert.equal(other.reason, 'one_body')
  assert.equal(core.bodies.get('sky'), null)
})

test('#258 a second claim on a body still dialling waits for that dial, not a new one', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  // A client that clicks Claim twice: the second click lands the same body, and
  // must not change the target of a socket that is still coming up.
  const first = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  const second = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  assert.equal(backendLeg.dialledTargets().length, 1, 'one dial, not two')
  warmABody(backendLeg)
  clock.tick(50)
  const [a, b] = await Promise.all([first, second])
  assert.equal(a.connected, true)
  assert.equal(b.connected, true)
  assert.equal(core.metrics.claimDials, 1)
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
})

// #1015: the incident. A player asked for a body to end, the session went down, and
// every later claim was refused with `one_body` naming the ended body until the
// process restarted. What refuses is the body the session holds, and a body it let go of
// holds nothing.
test('#1015 a body a player ended on request does not hold the next claim', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  await landABody({ core, backendLeg, clock })
  const ended = core.disconnectBody({ body: CLAIMED_BODY.body, server: CLAIMED_BODY.body, name: 'Bafbi' })
  assert.equal(ended.ended, true)
  assert.equal(core.session.state, 'down')

  // Another server, not the one that ended: the whole point of the incident.
  const other = { body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } }
  const next = core.connectClaimedBody(other)
  await Promise.resolve()
  warmABody(backendLeg)
  clock.tick(50)
  const landed = await next
  assert.equal(landed.connected, true, 'a body the session let go of refuses nothing')
  assert.equal(landed.body, other.body)
  assert.equal(backendLeg.dialledTargets().length, 2, 'the claim dialled the server it asked for')
  assert.equal(core.claimedBody, other.body)
})

// #1015: the other half of the incident. The body's server transferred the puppet to
// another machine while a claim named the address it left. The claim is released with
// nobody standing in the body, and the lane's one-body refusal names the server the body
// is on now, never the machine it left, where the player would debug a server that is
// answering. The player ends the body from the row they hold, and the next claim dials
// the server they asked for.
test('#1015 a transfer releases the claim and names the server the body is on', async () => {
  const logLines = []
  const rig = makeCore({ config: { picker: true }, logLines })
  await landABody(rig)
  const MOVED = { host: 'sky-2.excalia.fr', port: 25565 }
  const MOVED_BODY = pickSlug(MOVED.host + ':' + MOVED.port)
  const NEXT = { body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } }

  // The claim the incident had on the body. It is also what buys the body its retry
  // when the transfer ends the session (#261), so it is planted before the frame.
  rig.frontLeg.claim(CLAIMED_BODY.body, { name: 'Pilot' })

  // The claimed body's server hands the puppet on. Nobody is attached, so the puppet
  // moves alone and the lane serves the target.
  rig.backendLeg.deliver({ state: 'play', name: 'transfer', buffer: Buffer.from('transfer'), data: MOVED })
  rig.clock.tick(1000)
  assert.deepEqual(rig.events.at(-1).target, MOVED, 'the lane dials the server the body moved to')
  rig.backendLeg.setTarget(MOVED)
  warmABody(rig.backendLeg)
  assert.equal(rig.core.session.state, 'warm')

  // Nobody was standing in the body, so the hold the player made has no driver left:
  // it is released, and the row stops reading claimed for a server the lane is not on.
  assert.equal(rig.frontLeg.claimOn(CLAIMED_BODY.body), null, 'the claim the transfer left behind is released')
  // The record an operator reads names the server the body is on now, and not the one it
  // left: the leg is still pointed at the old address at this moment, so the address has
  // to come from the transfer.
  const released = logLines.find(line => line.event === 'claimReleased')
  assert.ok(released, 'the release writes its record')
  assert.equal(released.on, 'sky-2.excalia.fr:25565')
  assert.equal(released.claimedBy, 'Pilot')

  // The lane is serving one body, and that body is now on sky-2. The refusal names the
  // server it is on, because the incident's sentence named play2, a machine that was
  // answering.
  const held = await rig.core.connectClaimedBody(NEXT)
  assert.equal(held.connected, false)
  assert.equal(held.reason, 'one_body')
  assert.equal(held.body, CLAIMED_BODY.body, 'the body the lane holds is the one it dialled, under its own name')
  assert.equal(held.on, 'sky-2.excalia.fr:25565', 'and the sentence names the server it is on now')

  // The player ends the body from the row they hold, which is the flow the live session
  // used, and the next claim dials the server they asked for. No restart is involved.
  const ended = rig.core.disconnectBody({ body: CLAIMED_BODY.body, server: CLAIMED_BODY.body, name: 'Pilot' })
  assert.equal(ended.ended, true, 'the row still ends the body the lane is on')
  assert.equal(rig.core.session.state, 'down')

  const next = rig.core.connectClaimedBody(NEXT)
  await Promise.resolve()
  warmABody(rig.backendLeg)
  rig.clock.tick(50)
  const landed = await next
  assert.equal(landed.connected, true, 'a body the session let go of refuses nothing')
  assert.equal(landed.body, 'funblocks.fr_25565')
  assert.equal(rig.core.claimedBody, 'funblocks.fr_25565')
})

test('#258 a body that never warms is refused in bounded time, not held forever', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  // The body connects and then says nothing: no configuration, no login, no warm
  // marker. The wait is the only thing between the client and a hang.
  await Promise.resolve()
  assert.equal(backendLeg.connected, true)
  let settled = null
  dial.then(outcome => { settled = outcome })
  await Promise.resolve()
  assert.equal(settled, null, 'the landing waits while the body is still coming up')
  // Past the bound, the wait gives up. One tick, because the core sleeps on the
  // clock it was given rather than on a real timer.
  clock.tick(30_000)
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await dial
  assert.equal(settled.connected, false)
  assert.equal(settled.reason, 'body_not_warm')
  assert.equal(core.claimedBody, null)
  assert.equal(core.metrics.claimDialsFailed, 1)
})

test('#258 a claim that timed out waiting for its body waits again instead of dialling a second', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const first = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  // The body logs in and caches its configuration, and never sends the warm
  // marker: a connected body no client can be released on yet.
  warmABody(backendLeg, { marker: false })
  clock.tick(30_000)
  const timedOut = await first
  assert.equal(timedOut.connected, false)
  assert.equal(timedOut.reason, 'body_not_warm')
  assert.equal(backendLeg.dialledTargets().length, 1)

  // The picker offers the list again, so the client may click Claim again. The
  // second claim must wait on the body this session already dialled, not refuse a
  // client the picker just invited.
  const second = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  assert.equal(backendLeg.dialledTargets().length, 1, 'the second claim dialled nothing')
  backendLeg.deliver({ state: 'play', name: 'chunk_batch_finished', buffer: Buffer.from('marker'), data: {} })
  clock.tick(50)
  const warmed = await second
  assert.equal(warmed.connected, true)
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
  assert.equal(core.metrics.claimDials, 1)
  assert.equal(core.metrics.claimBodies, 1)
})

test('#258 a body with no cached configuration is not ready for a client, however warm it is', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  // Warm and logged in, but nothing to configure the client with: a client
  // released on this cache would land in a world it has no registries for.
  warmABody(backendLeg, { config: [] })
  let settled = null
  dial.then(outcome => { settled = outcome })
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  assert.equal(settled, null)
  clock.tick(30_000)
  await dial
  assert.equal(settled.connected, false)
  assert.equal(settled.reason, 'body_not_warm')
  assert.equal(settled.warm.configFrames, 0)
})

// #258 and a real backend: Paper 26.x never sends `chunk_batch_finished` to a
// protocol-leg client, and the cache's own comment on `forceWarm` says so. The
// service's startup knows, and pins the prefix after a grace window. The claim
// path did not, so a claim on a real Paper waited out its deadline, reported
// `body_not_warm` and gave the picker back. That is the dev lane: the body joined
// and cached its frames, and no claim ever landed.
test('a claim lands on a body whose backend never sends the batch marker', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(backendLeg, { marker: false })
  // One chunk, which is what a real Paper does send: the fallback releases a
  // client into terrain, never into an empty world.
  backendLeg.deliver({ state: 'play', name: 'map_chunk', buffer: Buffer.from('chunk'), data: { x: 0, z: 0 } })
  clock.tick(CLAIM_WARM_GRACE_MS)
  const outcome = await dial
  assert.equal(outcome.connected, true, 'the body is attach-ready once its prefix is pinned')
  assert.equal(core.cache.warm, true, 'the claim pinned the prefix at its current edge')
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
  assert.equal(core.metrics.claimBodies, 1)
  assert.equal(core.metrics.claimDialsFailed, 0)
})

// #399: the counter a claim used to read counts every chunk that ever arrived, so
// a body that cached a chunk and then unloaded it looked like terrain. It is not:
// the replay hands the client the chunk and then takes it away, and the client
// lands in an empty world, which is the failure the chunk gate exists to prevent
// (#87).
test('#399 a claim refuses a body whose only chunk was unloaded, and lands on one that kept it', async () => {
  const unloaded = makeCore({ config: { picker: true } })
  const dial = unloaded.core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(unloaded.backendLeg, { marker: false, chunks: [{ x: 0, z: 0 }, { x: 0, z: 0, unload: true }] })
  assert.equal(unloaded.core.cache.stats().chunkFrames, 1, 'one chunk frame did arrive')
  unloaded.clock.tick(CLAIM_WARM_TIMEOUT_MS)
  const refused = await dial
  assert.equal(refused.connected, false, 'terrain that is gone cannot back a client')
  assert.equal(refused.reason, 'body_not_warm')
  assert.equal(unloaded.core.cache.warm, false, 'and nothing pinned the prefix on it')

  // The same body, still holding one of its two chunks: that is terrain, so the
  // fallback lands the client exactly as it does on a body that never unloaded.
  const kept = makeCore({ config: { picker: true } })
  const landing = kept.core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  warmABody(kept.backendLeg, {
    marker: false,
    chunks: [{ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 0, z: 0, unload: true }]
  })
  kept.clock.tick(CLAIM_WARM_GRACE_MS)
  const landed = await landing
  assert.equal(landed.connected, true, 'one chunk still there is enough to land on')
  assert.equal(kept.core.cache.warm, true)
  assert.equal(kept.core.claimedBody, CLAIMED_BODY.body)
})

test('a claim still refuses a body that cached no chunk at all', async () => {
  const { core, backendLeg, clock } = makeCore({ config: { picker: true } })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  // The configuration and the play login, and no terrain: a client released here
  // would land in an empty world and fall.
  warmABody(backendLeg, { marker: false })
  clock.tick(CLAIM_WARM_TIMEOUT_MS)
  const outcome = await dial
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'body_not_warm')
  assert.equal(core.metrics.claimBodies, 0)
})

// #597: one snapshot, read where the offline loopback used to assemble it. The
// claim's own record is read off the leg's board (`claimOn`), the stage is the
// session's, the warm flag is the cache's, and the count is the channels the core
// was told about. Nothing here is cached: the row is read from the bags at the
// call, so a snapshot taken after a claim reads the claim.
test('#597 a claim on a served body reads as one snapshot', async () => {
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })
  // The body's canonical name is the address a row dials (#265), which is also the
  // name the front records a claim against.
  const body = CLAIMED_SERVER
  const dial = core.connectClaimedBody({ body, target: CLAIMED_BODY.target })
  await Promise.resolve()
  warmABody(backendLeg)
  clock.tick(50)
  assert.equal((await dial).connected, true)
  // The claim, recorded where a player answers the body's own dialog.
  frontLeg.claim(body, { name: 'Pilot', holder: 'holder-4' })

  const { bodies } = core.laneState()
  assert.equal(bodies.length, 1, 'one session serves one body (#261)')
  assert.deepEqual(bodies[0], {
    body,
    server: CLAIMED_BODY.target,
    state: 'warm',
    claim: { body, server: body, holder: 'holder-4', name: 'Pilot', at: 0 },
    spectators: 0,
    warm: true
  })
})

// #631: the claim a test plants is the claim the board records, because the double
// holds the board (`createClaims` in src/core/claims.js) instead of a map and a
// literal of its own. The board is the oracle here, not a hand-written row: `#597`
// above pins what a reader sees, and this pins where that row comes from.
test('#631 a claim planted on the fake is the claim the board records', async () => {
  const { frontLeg } = makeCore({ config: { picker: true } })
  const body = CLAIMED_SERVER
  const recorded = createClaims().claim({ body, server: body, holder: 'holder-7', name: 'Pilot', at: 0 })

  // A body's claim carries every field the board's own copy carries, and no other.
  const planted = frontLeg.claim(body, { name: 'Pilot', holder: 'holder-7', at: 0 })
  assert.deepEqual(planted, recorded.claim, 'the double records the claim the board records')
  assert.deepEqual(frontLeg.claimOn(body), recorded.claim, 'and reads it back as the board reads it')

  // The board's two rules reach the double, so a test cannot plant a state
  // production cannot reach: a second holder on a claimed body is refused, and the
  // claim that refused it stands.
  assert.throws(() => frontLeg.claim(body, { name: 'Rival', holder: 'holder-8' }),
    new RegExp(CLAIM_REFUSAL.TAKEN), 'a rival claim is refused, as the board refuses it')
  assert.equal(frontLeg.claimOn(body).holder, 'holder-7', 'and the incumbent claim is the one left holding it')

  // A read is a copy: writing into what a reader got back does not change the
  // claim the next reader sees, which is what the real leg's `claimOn` gives.
  const copy = frontLeg.claimOn(body)
  copy.holder = 'someone-else'
  assert.equal(frontLeg.claimOn(body).holder, 'holder-7', 'a reader cannot write into the claim it read')
})

test('#1016 a claim whose dial the resolver refused names the record to fix', async () => {
  const logLines = []
  const { core, backendLeg } = makeCore({ config: { picker: true }, logLines })
  // The real leg asks src/legs/srv.js at the socket and rejects with this code when the
  // lookup failed (test/legs/srv-dial.test.js is the leg's own case). This double stands
  // in for that rejection: what this file pins is what the claim reports about it.
  backendLeg.connect = () => Promise.reject(Object.assign(
    new Error('backend dial refused for funblocks.fr:25565: _minecraft._tcp.funblocks.fr srv_lookup_failed'),
    { code: 'srv_unresolved', srvReason: 'srv_lookup_failed', srvRecord: '_minecraft._tcp.funblocks.fr' }
  ))
  const outcome = await core.connectClaimedBody({
    body: pickSlug('funblocks.fr:25565'),
    server: 'funblocks.fr:25565',
    target: { host: 'funblocks.fr', port: 25565 }
  })
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'srv_unresolved',
    'a refused lookup is named, not reported as a connect that failed for no stated cause')
  const failed = logLines.find(line => line.event === 'claimDialFailed')
  assert.ok(failed, 'the dial failure is recorded')
  assert.equal(failed.reason, 'srv_unresolved')
  assert.equal(failed.srvReason, 'srv_lookup_failed')
  assert.equal(failed.srvRecord, '_minecraft._tcp.funblocks.fr', 'the record a player\'s report is answered by')
  // #265: the record is not what the body is. The dial asked for the row the operator wrote,
  // so the cache and the claim stay keyed by that address.
  assert.deepEqual(backendLeg.dialledTargets().at(-1),
    { host: 'funblocks.fr', port: 25565, keepCookies: false, transfer: false })
})
