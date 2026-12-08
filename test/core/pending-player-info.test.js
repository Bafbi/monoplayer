// #1030: the held `player_info` adds. The frame the state cache may not keep (#1027) and the
// body it depends on cannot do without, held outside the cache and read by the replay.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createPendingPlayerInfo } from '../../src/core/pending-player-info.js'
import { synthAttach } from '../../src/core/join-synth.js'

const A = '9e71febf-0000-4000-8000-0000000000a1'
const B = '9e71febf-0000-4000-8000-0000000000b2'
const C = '9e71febf-0000-4000-8000-0000000000c3'

// The form the holder keys a player by: two spellings of one uuid are one player.
const key = uuid => uuid.replace(/-/g, '').toLowerCase()

const add = (...uuids) => ({
  state: 'play',
  buffer: Buffer.from('backend:add:' + uuids.join(',')),
  data: { action: { add_player: true }, data: uuids.map(uuid => ({ uuid, player: { name: 'Player' } })) }
})

const update = (...uuids) => ({
  state: 'play',
  buffer: Buffer.from('backend:update:' + uuids.join(',')),
  data: { action: { update_latency: true }, data: uuids.map(uuid => ({ uuid, latency: 20 })) }
})

const remove = (...uuids) => ({
  state: 'play',
  buffer: Buffer.from('backend:remove:' + uuids.join(',')),
  data: { action: { remove_player: true }, data: uuids.map(uuid => ({ uuid })) }
})

test('an add is held, and the uuids it names are the ones it is keyed by', () => {
  const players = createPendingPlayerInfo()
  assert.equal(players.held, false)

  assert.deepEqual(players.record(add(A)), { added: 1, dropped: 0, held: 1 })
  assert.equal(players.size, 1)
  assert.deepEqual(players.peek(), [{ name: 'player_info', uuids: [key(A)] }])
  assert.equal(players.list()[0].buffer.toString(), 'backend:add:' + A, 'held as the backend sent it')
})

test('one frame that names two players is one entry, keyed by both', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A, B))

  assert.equal(players.list().length, 1, 'a frame is not split: this tree relays bytes')
  assert.equal(players.size, 2)
  assert.deepEqual(players.peek()[0].uuids, [key(A), key(B)])
})

// #1027: an update is live-only and is never replayed. What is held is the add, so a replayed
// update with no add behind it — the disconnect — cannot happen, and no update is held at all.
test('#1027 an update is not held', () => {
  const players = createPendingPlayerInfo()

  assert.deepEqual(players.record(update(A)), { added: 0, dropped: 0, held: 0 })
  assert.equal(players.held, false)
})

test('a later add for a player replaces the frame that announced it', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A))
  players.record(add(A, B))

  // The first frame named only A, and A is not announced twice.
  assert.deepEqual(players.peek(), [{ name: 'player_info', uuids: [key(A), key(B)] }])
  assert.equal(players.size, 2)
  assert.equal(players.list()[0].buffer.toString(), 'backend:add:' + A + ',' + B)
})

test('a frame left naming nobody by a later add is dropped', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A, B))
  // A frame that reappears for both players: the old frame has no uuid left to announce.
  players.record(add(A))
  players.record(add(B))

  assert.deepEqual(players.peek().map(entry => entry.uuids), [[key(A)], [key(B)]], 'one entry per player, capture order kept')
  assert.equal(players.list().length, 2)
})

test('a removed player is not announced, and the others in its frame still are', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A, B))
  assert.deepEqual(players.record(remove(B)), { added: 0, dropped: 1, held: 1 })

  assert.deepEqual(players.peek().map(entry => entry.uuids), [[key(A)]])
  assert.equal(players.list()[0].buffer.toString(), 'backend:add:' + A + ',' + B, 'and the bytes are whole')
})

test('a player the bound dropped is the oldest announcement, never the newest', () => {
  const players = createPendingPlayerInfo({ maxPlayers: 2 })
  players.record(add(A))
  players.record(add(B))
  players.record(add(C))

  assert.deepEqual(players.peek().flatMap(entry => entry.uuids), [key(B), key(C)])
  assert.equal(players.size, 2)
})

test('the state a replay is built from is the snapshot with the adds beside it', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A))
  const snapshot = { warm: true, entities: [{ name: 'entity_metadata', buffer: Buffer.from('x'), data: { entityId: 7 } }] }

  const replayState = players.forReplay(snapshot)

  assert.equal(replayState.warm, true, 'the state the cache holds is untouched')
  assert.equal(replayState.entities.length, 1)
  assert.equal(replayState.players.length, 1)
  assert.equal(snapshot.players, undefined, 'and the snapshot passed in is not changed')
  assert.equal(replayState.players[0], players.list()[0], 'the replay and a count of it name the same frame')
})

test('the replay places a held add in front of the body it is the condition of', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A))
  const spawn = { name: 'spawn_entity', buffer: Buffer.from('backend:spawn'), data: { entityId: 77, objectUUID: A } }
  const snapshot = players.forReplay({ config: [], prefix: [], chunks: [], blocks: [], inventories: [], latest: [], generic: [], entities: [spawn] })

  const { frames } = synthAttach({ snapshot, pose: { x: 0, y: 0, z: 0 }, teleportId: 0 })

  assert.deepEqual(frames.map(frame => frame.name), ['player_info', 'spawn_entity', 'position'],
    'the add, the body it is the condition of, and the pose the replay always states')
})

test('clear drops every held player, and says how many', () => {
  const players = createPendingPlayerInfo()
  players.record(add(A, B))

  assert.deepEqual(players.clear(), { dropped: 2 })
  assert.equal(players.held, false)
  assert.deepEqual(players.list(), [])
})

test('the input guards name what is wrong', () => {
  const players = createPendingPlayerInfo()

  assert.throws(() => players.record({ state: 'play', name: '', buffer: Buffer.from('x') }), /requires a frame name/)
  assert.throws(() => players.record({ state: 'play', buffer: 'not a buffer' }), /requires the frame buffer/)
  assert.throws(() => players.record({ state: 'configuration', buffer: Buffer.from('x') }), /state must be play/)
  assert.throws(() => players.forReplay(null), /requires a snapshot/)
})

test('a frame that names no player holds nothing', () => {
  const players = createPendingPlayerInfo()

  assert.deepEqual(players.record({ state: 'play', buffer: Buffer.from('x'), data: { action: { add_player: true } } }),
    { added: 0, dropped: 0, held: 0 })
})
