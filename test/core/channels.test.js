// #269: the channel. One attaching player's delivery of one body: whether it is
// the driver or a spectator, what it has been sent, and its own client settings.
// The claim (src/core/claims.js) decides who may drive a body; this registry
// decides what each connection on that body has been handed. Nothing here reads a
// clock, touches a socket, or writes a frame: the caller passes the moment and the
// frame it delivered.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CHANNEL_ROLES,
  channelIdentity,
  createChannels,
  recordIdentity,
  stampIdentity
} from '../../src/core/channels.js'

const BODY = 'gate-paper:25565'

test('#269 a body serves a driver and a spectator, each with its own delivery state', () => {
  const channels = createChannels()
  const driver = channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot', at: 1000 })
  const spectator = channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.SPECTATOR, name: 'Watcher', at: 2000 })

  assert.equal(driver.ok, true)
  assert.equal(spectator.ok, true)
  assert.equal(driver.channel.role, 'driver')
  assert.equal(spectator.channel.role, 'spectator')

  // What each has been sent is its own. The driver has been following the body
  // since it landed; the spectator arrived after.
  channels.noteDelivery({ id: 'c1', state: 'play', name: 'map_chunk' })
  channels.noteDelivery({ id: 'c1', state: 'play', name: 'entity_velocity' })
  channels.noteDelivery({ id: 'c2', state: 'play', name: 'map_chunk' })
  channels.markReplay('c2')

  const after = channels.on(BODY)
  assert.equal(after.length, 2)
  assert.equal(after[0].role, 'driver', 'the driver comes first, so a caller can read the body\'s owner')
  assert.deepEqual(after[0].delivered, {
    frames: 2,
    play: 2,
    configuration: 0,
    bytes: 0,
    last: { state: 'play', name: 'entity_velocity' },
    replays: 0
  })
  assert.deepEqual(after[1].delivered, {
    frames: 1,
    play: 1,
    configuration: 0,
    bytes: 0,
    last: { state: 'play', name: 'map_chunk' },
    replays: 1
  })
  assert.equal(channels.driverOf(BODY).id, 'c1')
  assert.equal(channels.size, 2)
})

// #1127: the square a channel's client keeps is on the record, because a withhold is
// invisible without it: `clientViewWithheld` counts frames and says nothing about the
// square they fell outside of. The fact is the client's (#1040), and it arrives one part
// at a time, so the record states each part or its absence. #263 D2 asks a key be written
// where the thing it names exists: a square exists as a fact about the client from the
// moment its channel opens, and the three parts are what the leg has been told so far.
test('#1127 a channel carries the square it was told, part by part, or the absence of each', () => {
  const channels = createChannels()
  const opened = channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot', at: 1000 })

  assert.deepEqual(opened.channel.view, { x: null, z: null, radius: null },
    'a channel that was told no square carries the absence of each part, and not a missing key')

  assert.deepEqual(channels.noteView('c1', { radius: 4 }).view, { x: null, z: null, radius: 4 },
    'a radius the socket took is what the client keeps so far, and the centre it was never told stays absent')
  assert.deepEqual(channels.noteView('c1', { x: 3, z: -7 }).view, { x: 3, z: -7, radius: 4 },
    'the centre completes the square, and the radius it was told is not overwritten by it')

  assert.equal(channels.noteView('nobody', { radius: 4 }), null, 'a channel the registry does not hold takes no square')
  assert.deepEqual(channels.noteView('c1', {}).view, { x: 3, z: -7, radius: 4 },
    'a statement that names no part changes nothing')
  assert.throws(() => channels.noteView('c1', { radius: 2.5 }), TypeError,
    'a radius that is not a chunk count is a caller mistake and is refused')

  // A reader holds a copy, the way every other field of the record is read.
  const view = channels.of('c1')
  view.view.radius = 40
  assert.equal(channels.of('c1').view.radius, 4, 'a square written back into a view cannot reach the registry')
})

test('#269 two clients on one body never share one record', () => {
  const channels = createChannels()
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot' })
  channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.SPECTATOR, name: 'Watcher' })

  // Each client's own client information, recorded where it arrives.
  channels.settings('c1', { locale: 'en_gb', viewDistance: 8 })
  channels.settings('c2', { locale: 'fr_fr', viewDistance: 32 })

  const [driver, spectator] = channels.on(BODY)
  assert.deepEqual(driver.settings, { locale: 'en_gb', viewDistance: 8 })
  assert.deepEqual(spectator.settings, { locale: 'fr_fr', viewDistance: 32 })

  // A record a caller reads is a copy: writing to it cannot reach the registry.
  driver.settings.locale = 'de_de'
  assert.equal(channels.of('c1').settings.locale, 'en_gb')
})

test('#269 one body carries one driver: a second driver is refused with the one that holds it', () => {
  const channels = createChannels()
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot' })

  const rival = channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Rival' })

  assert.equal(rival.ok, false)
  assert.equal(rival.reason, 'driver_held')
  assert.equal(rival.channel.id, 'c1', 'the refusal names the channel that holds the body')
  assert.equal(rival.channel.name, 'Pilot')
  assert.equal(channels.size, 1, 'a refused channel is not opened')
  assert.equal(channels.of('c2'), null)
})

test('#269 the leg names the body it serves by the one driver channel it holds', () => {
  const channels = createChannels()
  assert.equal(channels.driverChannel(), null)
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.SPECTATOR })
  assert.equal(channels.driverChannel(), null, 'a spectator does not name a body the leg drives')
  channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot' })
  assert.equal(channels.driverChannel().id, 'c2')
  assert.equal(channels.driverChannel().body, BODY)
  channels.close('c2')
  assert.equal(channels.driverChannel(), null, 'the body outlives its driver, and so does its spectator')
})

test('#269 a spectator on another body is not this body\'s spectator', () => {
  const channels = createChannels()
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER })
  channels.open({ id: 'c2', body: 'other:25565', role: CHANNEL_ROLES.SPECTATOR })

  assert.deepEqual(channels.on(BODY).map(channel => channel.id), ['c1'])
  assert.deepEqual(channels.on('other:25565').map(channel => channel.id), ['c2'])
  assert.equal(channels.driverOf('other:25565'), null)
})

test('#269 a channel ends with its connection, and the body keeps whatever is left', () => {
  const channels = createChannels()
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot' })
  channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.SPECTATOR, name: 'Watcher' })

  const released = channels.close('c1')
  assert.equal(released.id, 'c1')
  assert.equal(released.role, 'driver')
  assert.equal(channels.driverOf(BODY), null, 'the body has no driver, and its spectator still watches')
  assert.deepEqual(channels.on(BODY).map(channel => channel.id), ['c2'])
  assert.equal(channels.close('c1'), null, 'closing a channel twice releases nothing')
  assert.equal(channels.close('unknown'), null)

  channels.close('c2')
  assert.deepEqual(channels.on(BODY), [], 'the last channel of a body leaves nothing behind')
  assert.equal(channels.size, 0)
})

test('#269 a channel is opened with a connection id and a role', () => {
  const channels = createChannels()
  assert.throws(() => channels.open({ body: BODY, role: CHANNEL_ROLES.DRIVER }), TypeError)
  assert.throws(() => channels.open({ id: '', body: BODY, role: CHANNEL_ROLES.DRIVER }), TypeError)
  assert.throws(() => channels.open({ id: 'c1', body: BODY, role: 'owner' }), TypeError)
  assert.equal(channels.open({ id: 'c1', role: CHANNEL_ROLES.SPECTATOR }).ok, true,
    'a channel the lane admits without a claim has no body, which is the lane\'s own')
  assert.equal(channels.of('c1').body, null)

  const again = channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.SPECTATOR })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'in_use', 'one connection, one channel')
})

// #417: the bytes a channel was delivered, counted where the frame is written.
// A frame's length is the one number that says what a cap would be capping, and
// the caller that holds the buffer is the only one that knows it.
test('#417 a channel counts the bytes it was delivered', () => {
  const channels = createChannels()
  channels.open({ id: 'c1', body: BODY, role: CHANNEL_ROLES.DRIVER })
  channels.open({ id: 'c2', body: BODY, role: CHANNEL_ROLES.SPECTATOR })

  channels.noteDelivery({ id: 'c1', state: 'play', name: 'map_chunk', bytes: 51493 })
  channels.noteDelivery({ id: 'c1', state: 'configuration', name: 'registry_data', bytes: 4000 })
  // A caller that holds no buffer measures nothing, and the count holds what it
  // measured rather than inventing a length for the frame it could not see.
  channels.noteDelivery({ id: 'c1', state: 'play', name: 'player_info' })
  channels.noteDelivery({ id: 'c2', state: 'play', name: 'map_chunk', bytes: 51493 })

  assert.deepEqual(channels.of('c1').delivered, {
    frames: 3,
    play: 2,
    configuration: 1,
    bytes: 55493,
    last: { state: 'play', name: 'player_info' },
    replays: 0
  })
  assert.equal(channels.of('c2').delivered.bytes, 51493,
    'a late spectator counts its own bytes, not the driver\'s')

  // A length that is not a byte count is a caller's mistake, not a measurement
  // of zero: a negative or fractional value would make the sum lie quietly.
  assert.throws(() => channels.noteDelivery({ id: 'c1', bytes: -1 }), TypeError)
  assert.throws(() => channels.noteDelivery({ id: 'c1', bytes: 1.5 }), TypeError)
  assert.throws(() => channels.noteDelivery({ id: 'c1', bytes: '12' }), TypeError)
  assert.equal(channels.noteDelivery({ id: 'unknown', bytes: 5 }), null,
    'a frame for a channel the registry does not hold counts nothing')
})

// #416: the identity a record carries: the account that serves the lane, the body
// the record is about, and the channel it was written on. One function decides the
// shape, so a caller never repeats the three keys, and a key that names nothing is
// left out rather than written as null (#263 D2).
test('#416 a record identity names what exists and omits what does not', () => {
  assert.deepEqual(recordIdentity({ account: 'sky' }), { account: 'sky' })
  assert.equal('body' in recordIdentity({ account: 'sky' }), false,
    'a body that does not exist is absent, not null (#263 D2)')
  assert.equal('channel' in recordIdentity({ account: 'sky', body: '', channel: null }), false,
    'an empty body and a null channel name nothing')
  assert.deepEqual(
    recordIdentity({ account: 'sky', body: 'paper', channel: 'holder-1' }),
    { account: 'sky', body: 'paper', channel: 'holder-1' },
    'all three, when all three exist')
})

test('#416 the identity fills what a record leaves out and a record keeps the body it names', () => {
  const stamped = stampIdentity(
    { username: 'Bafbi', body: null },
    { account: 'sky', body: 'paper', channel: 'holder-1' })

  assert.deepEqual(stamped, { username: 'Bafbi', account: 'sky', body: 'paper', channel: 'holder-1' },
    'a null body on the record is replaced by the identity, never written')
  assert.equal(stampIdentity({ body: 'nether' }, { account: 'sky', body: 'paper' }).body, 'nether',
    'a record that names another body keeps its own')
  assert.equal('body' in stampIdentity({ body: '' }, { account: 'sky' }), false,
    'and an empty one names nothing, so it is absent')
})

test('#416 a channel names its own identity, and a connection holding none names nothing', () => {
  const channels = createChannels()
  assert.deepEqual(channelIdentity(channels.of('holder-1')), {},
    'a connection that holds no channel has no identity to write')
  assert.deepEqual(channelIdentity(null), {}, 'and the absent channel is not an error')

  channels.open({ id: 'holder-1', body: BODY, role: CHANNEL_ROLES.DRIVER, name: 'Pilot' })
  assert.deepEqual(channelIdentity(channels.of('holder-1')), { body: BODY, channel: 'holder-1' })

  channels.open({ id: 'holder-2', role: CHANNEL_ROLES.SPECTATOR })
  assert.deepEqual(channelIdentity(channels.of('holder-2')), { channel: 'holder-2' },
    'a channel the lane admitted with no claim has no body key')
})
