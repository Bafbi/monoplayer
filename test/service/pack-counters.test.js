// #1184: the two write paths that hand a held pack to a client are two counters, and this case
// holds them apart. `resendPendingPacks` writes the packs a client's own attach is owed and
// counts `resourcePacksResent`; `offerPack` writes one pack on one channel, a spectator's landing
// chiefly, and counts `resourcePacksOffered` (#1164).
//
// The subject is the pair and not either path, which is why it is its own file rather than a case
// in test/service/spectate.test.js or test/service/transfer.test.js. Each half asserts the other
// counter unmoved: a write that raised both would keep both names right and pass a case that read
// one. Both directions are why the two halves are one case.
//
// Seam: the fake-integration rig (test/support/harness.js). A real socket hides which write the
// service made; `core.metrics` is the service's own object, and `frontLeg.frames()` is what
// reached a client. The resend half runs over a real socket in the loopback rung's O47, and the
// offer half in its O80, where a lane's own holder keeps the pack and a real client lands on it.
// This case is the cheap one, and it is the one that holds the pair apart.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { pickSlug } from '../../src/core/picker.js'
import { landABody, makeCore, warmACore } from '../support/harness.js'

const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const WATCHER = '11111111-2222-3333-4444-555555555555'
const PACK_UUID = 'c1ee6e3e-0000-4000-8000-00000000c1ee'
// The body a spectator watches: a server that is not the lane's configured backend, so "the body
// this lane serves" and "the body it was configured with" stay apart
// (test/service/spectate.test.js's own fixture).
const TARGET = { host: '127.0.0.1', port: 25566 }
const CLAIMED = { body: pickSlug(TARGET.host + ':' + TARGET.port), target: TARGET }

// One held pack, in the state the backend sent it. A configuration-state frame is the one a
// spectator's landing has to write, because a client in play cannot parse the packet id it arrived
// with; the resend takes a play-state one as the bytes the backend sent.
const PACK = (state = 'play') => ({
  state,
  name: 'add_resource_pack',
  buffer: Buffer.from(state + ':add_resource_pack'),
  data: { uuid: PACK_UUID, url: 'https://example.invalid/pack.zip', hash: '', forced: false, prompt: null }
})

test('#1184 one held pack is a resend on an attach and an offer on a spectator landing', async () => {
  // The attach: the pack arrives with nobody attached, so the puppet answers it and the holder
  // keeps the copy. The client that attaches next is owed it, and that write is the resend.
  const attached = makeCore()
  warmACore(attached)
  attached.backendLeg.deliver(PACK())
  assert.equal(attached.core.pendingPacks.held, true,
    'the puppet answered the pack for the account, and the copy is held for the next client')

  const resentBefore = attached.core.metrics.resourcePacksResent
  const offeredBefore = attached.core.metrics.resourcePacksOffered
  attached.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  attached.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(attached.core.metrics.resourcePacksResent, resentBefore + 1,
    'the attach resent the one held pack to the client it is serving')
  assert.equal(attached.core.metrics.resourcePacksOffered, offeredBefore,
    'and an offer is the other path: no channel was offered a pack, so the offer counter did not move')
  assert.equal(
    attached.frontLeg.frames().filter(frame => frame.name === 'add_resource_pack').length,
    1,
    'one pack on the wire, which is the write the resend counted'
  )

  // The landing: the same pack held on a body a spectator watches. A spectator arrives in play,
  // so the configuration-state frame is offered to its channel in the state it is in, and nothing
  // in that path is an attach.
  const watched = makeCore({ config: { picker: true } })
  await landABody(watched, CLAIMED)
  watched.backendLeg.deliver(PACK('configuration'))
  assert.equal(watched.core.pendingPacks.held, true, 'no client could take it, so the holder kept it')
  assert.equal(watched.core.metrics.resourcePacksRelayed, 0,
    'nobody was in a state that could take it, so the relay wrote it to nobody')

  const resentMark = watched.core.metrics.resourcePacksResent
  const offeredMark = watched.core.metrics.resourcePacksOffered
  const view = watched.core.spectateView({ name: 'Watcher', uuid: WATCHER, channel: 'spectator-channel' })
  assert.equal(view.watching, true, 'the body is served and up, so the client may watch it')
  assert.equal(view.packsOffered, 1, 'the landing says how many packs it offered')
  assert.equal(watched.core.metrics.resourcePacksOffered, offeredMark + 1,
    'the landing offered the one held pack on its channel, and that is what the offer counter counts')
  assert.equal(watched.core.metrics.resourcePacksResent, resentMark,
    'and a landing resends nothing: a resend is a pack a client\'s own attach was owed, and this one was owed nothing')
  assert.equal(
    watched.frontLeg.frames().filter(frame => frame.name === 'add_resource_pack').length,
    1,
    'one pack on that channel, which is the write the offer counter counted'
  )
})
