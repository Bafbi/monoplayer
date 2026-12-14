// #258: the landing's rules, at the fake-integration seam. The offline loopback
// rung (O58) proves the whole path over real sockets. What is cheap to pin here is
// the part a socket would hide: which dials a claim is allowed to make, and what a
// claim gets when it is not. #260 gave each body its own cache. This file still
// holds one body per session, which is #261's lifetime and #269's delivery.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CLAIM_REFUSAL, createClaims } from '../../src/core/claims.js'
import { CUSTODY_LOCK_HELD } from '../../src/custody/cache.js'
import { createPickerBoard, pickSlug } from '../../src/core/picker.js'
import { CLAIM_WARM_GRACE_MS, CLAIM_WARM_TIMEOUT_MS, createMonoplayer, loadConfig } from '../../src/service/monoplayer.js'
import { createFakeBackendLeg, createFakeFrontLeg } from '../../src/legs/fake-legs.js'
import { fakeClock, followATransfer, landABody, makeCore, theBackendSendsItsJoin } from '../support/harness.js'

// The body a claim names, and the address its row carried. The address is a server
// the lane's configured backend is not, so "the claimed body's cache" and "the
// lane's own body" are two different caches.
const CLAIMED_BODY = { body: 'paper_25565', target: { host: '127.0.0.1', port: 25566 } }
// #260: the core keys a body's cache by the server the dial names.
const CLAIMED_SERVER = pickSlug(CLAIMED_BODY.target.host + ':' + CLAIMED_BODY.target.port)

// #1063: this is makeCore's rig, with one leg held to a contract the fake only records. A leg
// whose socket is up refuses to be pointed at another server (src/legs/live-backend.js,
// setTarget). #1071's green read the fake's answer to a call the live leg throws on, which is why
// it passed and the lane failed. The double is where that refusal belongs, and it is outside this
// ticket's fence (src/legs/fake-legs.js), so it is here for now: #1079 asks for it in the leg.
function makeStrictRig ({ logLines = null } = {}) {
  const clock = fakeClock()
  const fake = createFakeBackendLeg()
  // A leg that is the fake: its reads (connected, ended, target) answer from the fake, and the one
  // call the live leg refuses is the one this case refuses.
  const backendLeg = Object.create(fake, {
    setTarget: {
      value: (next, intent) => {
        if (fake.connected) throw new Error('cannot change the backend target while connected')
        return fake.setTarget(next, intent)
      }
    }
  })
  const frontLeg = createFakeFrontLeg()
  const core = createMonoplayer({
    config: loadConfig({ picker: true }),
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

// #1076: the drive this file used to carry is in the rig (test/support/harness.js,
// `followATransfer`), so a case here reaches the post-transfer state through the mechanism
// instead of performing it. It delivers the transfer frame, the socket's close, the reconnect the
// core schedules, and the dial the composition root makes, and it refuses a target the core does
// not announce. #1085's cases below use it the same way.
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
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })
  // The claim is on the board before its dial: the front records it and the dial answers
  // the record (#267), so a lane on a claimed body is the state this story is about.
  frontLeg.claim(CLAIMED_BODY.body, { name: 'Bafbi' })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  // The dial is in flight: the leg has the target and the session is booting.
  await Promise.resolve()
  assert.deepEqual(backendLeg.target, CLAIMED_BODY.target)
  assert.equal(backendLeg.dialledTargets().length, 1)
  // The claim is a fresh login: no transfer handshake and no cookies.
  assert.equal(backendLeg.dialledTargets()[0].transfer, false)
  assert.equal(backendLeg.dialledTargets()[0].keepCookies, false)

  theBackendSendsItsJoin(backendLeg)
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
  assert.equal(second.on, '127.0.0.1:25566', 'and the sentence names the server that holds it (#1015)')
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
  theBackendSendsItsJoin(backendLeg)
  clock.tick(50)
  const landed = await live
  assert.equal(landed.connected, true)
  assert.equal(core.claimedBody, CLAIMED_BODY.body)
})

test('#258 the same body may be redialled after its session faulted, and another body may not', async () => {
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })
  const first = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  theBackendSendsItsJoin(backendLeg)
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
  theBackendSendsItsJoin(backendLeg)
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
  theBackendSendsItsJoin(backendLeg)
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
  await landABody({ core, backendLeg, clock }, CLAIMED_BODY, { pose: null })
  const ended = core.disconnectBody({ body: CLAIMED_BODY.body, server: CLAIMED_BODY.body, name: 'Bafbi' })
  assert.equal(ended.ended, true)
  assert.equal(core.session.state, 'down')

  // Another server, not the one that ended: the whole point of the incident.
  const other = { body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } }
  const next = core.connectClaimedBody(other)
  await Promise.resolve()
  theBackendSendsItsJoin(backendLeg)
  clock.tick(50)
  const landed = await next
  assert.equal(landed.connected, true, 'a body the session let go of refuses nothing')
  assert.equal(landed.body, other.body)
  assert.equal(backendLeg.dialledTargets().length, 2, 'the claim dialled the server it asked for')
  assert.equal(core.claimedBody, other.body)
})

// #1015: the other half of the incident. The body's server transferred the puppet to
// another machine while a claim named the address it left. The claim is released with
// nobody standing in the body, and the release's record names the server the body is on
// now, never the machine it left, where the player would debug a server that is answering.
//
// #1063: and the next claim takes the lane. The owner's report is this state: the lane is
// on a body nobody claims, so nothing in it can refuse the claim that would take it. The
// claim ends the body it is on and dials the server the player asked for, in one step, and
// the lane then says it serves that body.
test('#1063 a claim after a followed transfer takes the body nobody claims', async () => {
  const logLines = []
  const rig = makeCore({ config: { picker: true }, logLines })
  await landABody(rig, CLAIMED_BODY, { pose: null })
  const MOVED = { host: 'sky-2.excalia.fr', port: 25565 }
  const NEXT = { body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } }

  // The claim the incident had on the body. It is also what buys the body its retry
  // when the transfer ends the session (#261), so it is planted before the frame.
  rig.frontLeg.claim(CLAIMED_BODY.body, { name: 'Pilot' })

  // The claimed body's server hands the puppet on. Nobody is attached, so the puppet
  // moves alone and the lane serves the target.
  const followed = await followATransfer(rig, MOVED)
  assert.deepEqual(followed.target, MOVED, 'the lane dials the server the body moved to')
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

  // #1015: while a claim holds the moved body, the refusal names the server it is on now and
  // never the one it left. The claim is put back on the body for this half, because the
  // transfer took the earlier one away.
  rig.frontLeg.claim(CLAIMED_BODY.body, { name: 'Pilot' })
  const held = await rig.core.connectClaimedBody(NEXT)
  assert.equal(held.connected, false)
  assert.equal(held.reason, 'one_body')
  assert.equal(held.body, CLAIMED_BODY.body, 'the body that holds the lane keeps its own name')
  assert.equal(held.on, 'sky-2.excalia.fr:25565', 'and the sentence names the server it is on now')
  rig.frontLeg.releaseClaimOn(CLAIMED_BODY.body)
  assert.equal(rig.frontLeg.claimOn(CLAIMED_BODY.body), null, 'and the body is free again')

  // #1063: the claim now takes the lane. The body the lane is on is a body nobody holds, so
  // the claim ends it and dials the server the player asked for, with no Disconnect and no
  // restart in between.
  const dialsBefore = rig.backendLeg.dialledTargets().length
  const endsBefore = rig.backendLeg.ended
  const next = rig.core.connectClaimedBody(NEXT)
  await Promise.resolve()
  const takeover = logLines.find(line => line.event === 'claimTakeover')
  assert.ok(takeover, 'the record names the body the lane gave up for this claim')
  assert.equal(takeover.body, NEXT.body, 'and the body the claim asked for')
  assert.equal(takeover.givenUp, CLAIMED_BODY.body, 'the body it gave up is the one the transfer moved')
  assert.equal(rig.core.session.state, 'boot')
  theBackendSendsItsJoin(rig.backendLeg)
  rig.clock.tick(50)
  const landed = await next
  assert.equal(landed.connected, true, 'a body nobody claims refuses nothing')
  assert.equal(landed.body, NEXT.body)
  assert.deepEqual(rig.backendLeg.target, NEXT.target, 'the dial named the server the player asked for')
  assert.equal(rig.backendLeg.dialledTargets().length, dialsBefore + 1, 'one dial, and it is the claim\'s')
  assert.equal(rig.backendLeg.ended, endsBefore + 1,
    'the body the lane was on ended before the dial, because it held nothing')
  assert.equal(rig.core.claimedBody, NEXT.body, 'the lane says it serves the body the player asked for')
})

// #1063: the one case the availability answer cannot decide alone. A client is standing in
// the body the lane serves and no claim holds it, so the body looks free to the answer and is
// not free to the session. The refusal is the session's own invariant, and its word for why
// rides the record. A sentence that said the body was available would send the player into a
// dial that takes a world away from the client inside it.
test('#1063 a body a client stands in, that no claim holds, is refused by the session', async () => {
  const rig = makeCore({ config: { picker: true } })
  await landABody(rig, CLAIMED_BODY)
  const client = { name: 'Bafbi', uuid: '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44' }
  rig.frontLeg.loginStart(client)
  assert.equal(rig.core.attachPlayer(client).attached, true)
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.frontLeg.claimOn(CLAIMED_BODY.body), null, 'and nobody claims the body the client is in')

  const refused = await rig.core.connectClaimedBody({ body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } })
  assert.equal(refused.connected, false)
  assert.equal(refused.reason, 'session_busy')
  assert.equal(refused.on, '127.0.0.1:25566', 'the sentence names the server the lane is on')
  assert.equal(rig.core.claimedBody, CLAIMED_BODY.body, 'and the lane still serves the body its client is in')
  assert.equal(rig.backendLeg.dialledTargets().length, 1, 'the refused claim dialled nothing')
})

// #1063: the other half of the takeover's rule. A body nobody claims is the lane's to give
// up, and a body somebody is watching is not: ending it takes a world away from a client that
// is standing in it, which is what #261 refuses a client's body for. A watcher holds no claim,
// so the claim board alone would call this body free.
test('#1063 a body somebody watches is not given up under them', async () => {
  const rig = makeCore({ config: { picker: true } })
  await landABody(rig, CLAIMED_BODY)
  rig.core.attachPlayer({ name: 'Pilot', uuid: null })
  // The driver leaves, and the claim goes with the connection. The body stays up, and a
  // watcher lands in it.
  rig.frontLeg.clientDisconnect({ reason: 'player_quit' })
  assert.equal(rig.frontLeg.claimOn(CLAIMED_BODY.body), null, 'nobody claims the body the lane is on')
  const view = rig.core.spectateView({ name: 'Watcher', uuid: null, channel: 'chan-watcher' })
  assert.equal(view.watching, true, 'a watcher is in the body')
  const endsBefore = rig.backendLeg.ended

  const refused = await rig.core.connectClaimedBody({ body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } })
  assert.equal(refused.connected, false)
  assert.equal(refused.reason, 'one_body')
  assert.equal(refused.body, CLAIMED_BODY.body, 'the refusal names the body the watcher is in')
  assert.equal(rig.core.session.state, 'detached', 'and the body under the watcher was not ended')
  assert.equal(rig.backendLeg.ended, endsBefore, 'no leg was ended for a body somebody is standing in')
})

// #1063: the case #1071's tests never drove, and the owner's own report. The lane followed a
// transfer away from the body a claim had named, and the player claimed that body back: the row
// still names the server, whose world is now elsewhere, and the lane is in it. Two facts have to
// agree for the claim to land: the body the lane serves keeps the name it had across the move
// (#889), and a claim for that body is answered from the session the lane already has.
//
// The fake backend records a retarget instead of refusing one, so this case models the refusal
// the real leg makes over a live socket (src/legs/live-backend.js, setTarget). The live lane threw
// and #1071's green read a record, which is why that green proved nothing about this case.
test('#1063 a claim on the body a followed transfer is in lands on it without a dial', async () => {
  const logLines = []
  const rig = makeStrictRig({ logLines })
  // The lane's own body, with a claim landed on it: the state the owner's lane was in before the
  // move.
  await landABody(rig, CLAIMED_BODY, { pose: null })
  const MOVED = { host: 'sky-2.excalia.fr', port: 25565 }
  await followATransfer(rig, MOVED)
  assert.equal(rig.core.session.state, 'warm', 'the lane is in the body the transfer moved it to')
  assert.equal(rig.core.claimedBody, CLAIMED_BODY.body, 'and the body keeps the name it had (#889)')

  // The player claims the server their row names, which is the body the lane is already in. The
  // front records the claim before it calls the lander, which is the order production uses.
  rig.frontLeg.claim(CLAIMED_BODY.body, { name: 'Bafbi' })
  const dialled = rig.backendLeg.dialledTargets().length
  const ended = rig.backendLeg.ended
  const back = await rig.core.connectClaimedBody(CLAIMED_BODY)
  assert.equal(back.connected, true,
    'the claim lands: the lane is in the body, so a player is not told a server that answered did not answer')
  assert.equal(back.body, CLAIMED_BODY.body)
  assert.equal(rig.backendLeg.dialledTargets().length, dialled, 'no second dial: the lane is already in the body')
  assert.equal(rig.backendLeg.ended, ended, 'and nothing was ended for the claim, because nothing had to be')
  assert.equal(rig.core.claimedBody, CLAIMED_BODY.body, 'the lane serves the body the player asked for')
  assert.equal(logLines.find(line => line.event === 'claimTakeover'), undefined,
    'the body was not given up: the claim took the session the lane had')
  const landed = logLines.find(line => line.event === 'claimOnServedBody')
  assert.ok(landed, 'the record says which body the claim was answered from, with no dial')
  assert.equal(landed.body, CLAIMED_BODY.body)
  assert.equal(landed.on, 'sky-2.excalia.fr:25565', 'and names the address the body is on now')
})


// #1063: the naming line's own case, and the one the reopened issue called a missing input. A claim
// dialled a body and the warm wait ran out, so the lane is on a body no landing has named while the
// claim board still holds it (#258: a refused landing leaves the claim standing). Then that body's
// server hands the puppet on. The move names the body it serves, so a claim for that body is
// answered from the session. Without the name, the lane would answer with the target's address and
// take a warm session over instead of handing the player into it.
test('#1063 a move names the body it lands on when no claim had named it', async () => {
  const logLines = []
  const rig = makeCore({ config: { picker: true }, logLines })
  // The body a row names, which is its address's slug (#265).
  const BODY = { body: CLAIMED_SERVER, target: CLAIMED_BODY.target }
  // The board first, as the front records it (#267), then the dial whose wait runs out.
  rig.frontLeg.claim(CLAIMED_SERVER, { name: 'Bafbi' })
  const dial = rig.core.connectClaimedBody(BODY)
  await Promise.resolve()
  theBackendSendsItsJoin(rig.backendLeg, { marker: false })
  rig.clock.tick(CLAIM_WARM_TIMEOUT_MS)
  const timedOut = await dial
  assert.equal(timedOut.connected, false)
  assert.equal(timedOut.reason, 'body_not_warm')
  assert.equal(rig.core.claimedBody, null, 'no claim landed, so no landing named the body')

  const MOVED = { host: 'sky-2.excalia.fr', port: 25565 }
  await followATransfer(rig, MOVED)
  assert.equal(rig.core.claimedBody, CLAIMED_SERVER,
    'the move names the body it left, which is the body it serves')
  assert.deepEqual(rig.backendLeg.target, MOVED, 'and the leg is on the address the body moved to')

  // A claim for that body is answered from the session the lane has: no dial, and no end.
  const dialled = rig.backendLeg.dialledTargets().length
  const ended = rig.backendLeg.ended
  const back = await rig.core.connectClaimedBody(BODY)
  assert.equal(back.connected, true, 'the claim lands on the body the lane is on')
  assert.equal(rig.backendLeg.dialledTargets().length, dialled, 'and dialled nothing for it')
  assert.equal(rig.backendLeg.ended, ended, 'and ended nothing for it')
})
// #1063: the sentence that lied. The leg refuses to be pointed at another server while its socket
// is up, and that refusal reached a player as "did not answer", for a lane that never asked the
// server. The transfer path above no longer reaches it. The word a player reads when anything
// does is the lane's own, and the record keeps the leg's word and its error for an operator.
test('#1063 a leg that refuses the retarget is a lane fault, not a server that never answered', async () => {
  const logLines = []
  const rig = makeStrictRig({ logLines })
  await landABody(rig, CLAIMED_BODY, { pose: null })
  // The body a player ended is a body the session let go of, so it holds nothing and the next
  // claim dials the server it asks for. The leg, meanwhile, carries a live socket. No caller in
  // the service makes that state: a requested end arms no reconnect (src/core/session.js, end),
  // so the dial below is this case's own, and it stands in for a leg that kept a socket the core
  // has stopped tracking. That is the state where the retarget is reached with a socket up, and
  // it is the lane's fault, not the server's.
  const ended = rig.core.disconnectBody({ body: CLAIMED_BODY.body, server: CLAIMED_BODY.body, name: 'Bafbi' })
  assert.equal(ended.ended, true, 'the fixture body ends, which is what lets the body go')
  await rig.backendLeg.connect()
  const refused = await rig.core.connectClaimedBody({ body: 'funblocks.fr_25565', target: { host: '127.0.0.1', port: 25567 } })
  assert.equal(refused.connected, false)
  assert.equal(refused.reason, 'body_unreachable',
    'the player reads that this lane could not join the server, which is what happened')
  const record = logLines.find(line => line.event === 'claimDialRefused' && line.reason === 'target_refused')
  assert.ok(record, 'and the record keeps the leg word for what refused')
  assert.match(record.error, /cannot change the backend target while connected/,
    'with the leg error beside it, so an operator is not sent to debug a server nobody asked')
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
  theBackendSendsItsJoin(backendLeg, { marker: false })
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
  theBackendSendsItsJoin(backendLeg, { config: [] })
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
  theBackendSendsItsJoin(backendLeg, { marker: false })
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
  theBackendSendsItsJoin(unloaded.backendLeg, { marker: false, chunks: [{ x: 0, z: 0 }, { x: 0, z: 0, unload: true }] })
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
  theBackendSendsItsJoin(kept.backendLeg, {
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
  theBackendSendsItsJoin(backendLeg, { marker: false })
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
  theBackendSendsItsJoin(backendLeg)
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
    move: { phase: 'idle', kind: null, restorePending: false },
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

// #1120: the twin of #1016 for the other fault with a word of its own. A custody lock
// refusal is the lane's account, not the server the player picked, and the outage's player
// was told a working server did not answer. The guard in
// test/tooling/claim-landing-title.test.js reads the *words* on this line and never which
// one the predicate picks, so inverting the ternary there has to fail here.
test('#1120 a claim whose dial the custody lock refused names the lane, not the server', async () => {
  const logLines = []
  const { core, backendLeg } = makeCore({ config: { picker: true }, logLines })
  // The real leg throws this from acquireTokens, before it opens a socket
  // (test/legs/custody-lock-claim.test.js is the leg's own case). This double stands in
  // for that error: what this file pins is what the claim reports about it.
  backendLeg.connect = () => Promise.reject(Object.assign(
    new Error('puppet token custody writer lock held (refusing to touch tokens; holder pid 1; pid_reused)'),
    {
      code: CUSTODY_LOCK_HELD,
      custody: { reason: 'writer_lock_held', holder: { pid: 1, acquiredAt: '2026-12-08T22:12:44.170Z' } }
    }
  ))
  const outcome = await core.connectClaimedBody({
    body: pickSlug('funblocks.fr:25565'),
    server: 'funblocks.fr:25565',
    target: { host: 'funblocks.fr', port: 25565 }
  })
  assert.equal(outcome.connected, false)
  assert.equal(outcome.reason, 'custody_busy',
    'the lane\'s own account is named, not a server that was never asked')
  const failed = logLines.find(line => line.event === 'claimDialFailed')
  assert.ok(failed, 'the dial failure is recorded')
  assert.equal(failed.reason, 'custody_busy')
  assert.deepEqual(failed.custody,
    { reason: 'writer_lock_held', pid: 1, acquiredAt: '2026-12-08T22:12:44.170Z' },
    'the operator reads the holder the owner\'s log carries')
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

// #1209: a picker row's word comes from three facts, and `bodyServed` is where the third
// one is answered: the body this lane cannot give up. A row is `available` when this
// answers null, because a claim is what dials it, and `down` when the body named here
// is the one a claim for another row is refused over (#1015, `one_body`). That answer
// is `bodyAvailability`'s, the module the claim's own dial asks, so the row and the
// claim are not two copies of the rule.
test('#1209 a lane answers which body it holds, and nothing holds it until a claim lands', async () => {
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })

  // Nothing dialled and nothing claimed: every row is a row a claim dials.
  assert.deepEqual(core.bodyServed(), { body: null, up: false, holds: null, coming: null })

  frontLeg.claim(CLAIMED_BODY.body, { name: 'Bafbi' })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  theBackendSendsItsJoin(backendLeg)
  clock.tick(50)
  assert.equal((await dial).connected, true)
  // The claim holds the body it landed on, so a row naming another server is one this
  // lane refuses a claim over.
  assert.deepEqual(core.bodyServed(),
    { body: CLAIMED_BODY.body, up: true, holds: CLAIMED_BODY.body, coming: null })

  // The driver's connection ends and the body stands: a claim for another row ends it and
  // dials its own server, so nothing holds this lane.
  frontLeg.releaseClaim(CLAIMED_BODY.body)
  assert.deepEqual(core.bodyServed(), { body: CLAIMED_BODY.body, up: true, holds: null, coming: null })
})

// #1223: a body that is still coming up is the one state a player is told to wait out, and the
// row said `down` — the word that tells them to give up. The fact was already in `bodyServed`:
// the body this lane has not let go of (`holds`, from `bodyAvailability`) is the body it is
// bringing up, for as long as that body is not up. A cold start on the live lane is about 90 s,
// which is long enough for a player to read the wrong word and quit.
test('#1223 a row for a body still coming up says connecting, and down still means nothing enters it', async () => {
  const { core, backendLeg, frontLeg, clock } = makeCore({ config: { picker: true } })
  const board = createPickerBoard()
  const rows = [{ name: 'paper:25565' }, { name: 'sky:25565' }]

  // A cold lane: nothing dialled and nothing claimed, so a claim is what enters the row.
  const [cold] = board.offer({ rows: [rows[0]], served: core.bodyServed() })
  assert.equal(cold.state, 'available', 'a row a claim dials is not one a player waits out')

  // A dial in flight. `claimedBody` is still null (it names a body a claim has landed on), so a
  // row built from it alone read `available` while a claim on it was refused. The lane holds the
  // body it is dialling, and that body is coming up.
  frontLeg.claim(CLAIMED_BODY.body, { name: 'Bafbi' })
  const dial = core.connectClaimedBody(CLAIMED_BODY)
  await Promise.resolve()
  const dialling = board.offer({ rows, served: core.bodyServed() })
  assert.equal(dialling[0].state, 'connecting', 'the body this lane is dialling is coming up')
  assert.equal(dialling[1].state, 'down', 'and a row it holds another body over still cannot be entered')

  theBackendSendsItsJoin(backendLeg)
  clock.tick(50)
  assert.equal((await dial).connected, true)

  // The body faults with the claim still on it. The session arms its retry and has not let the
  // body go (`LETS_GO` names the two states that do), so the body is on its way back rather than
  // gone: a claim on it is not refused, and the row says so. The other row reads `available`
  // here, because the closed socket is not a body this lane holds: the two facts part company in
  // exactly this state, which is why the row cannot read one for the other.
  backendLeg.deliverEnd({ reason: 'body_fault' })
  assert.equal(core.session.state, 'reconnecting')
  const reconnecting = board.offer({ rows, served: core.bodyServed() })
  assert.equal(reconnecting[0].state, 'connecting', 'a reconnecting session is a body on its way back')
  assert.equal(reconnecting[1].state, 'available', 'and a row this lane holds nothing over is still a claim away')
})

