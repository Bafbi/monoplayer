// B1 target: join-synth ordered attach stream (pure).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { synthAttach, synthBackendPosition, LEG_OWNED } from '../../src/core/join-synth.js'
import { createStateCache } from '../../src/core/state-cache.js'
import { NOT_REPLAYABLE } from '../../src/core/clientbound-policy.js'

const b = n => Buffer.from(`frame:${n}`)

function freshSnapshot () {
  const entry = (name, data = {}) => ({ name, buffer: b(name), data })
  return {
    config: [entry('registry_data'), entry('select_known_packs'), entry('keep_alive')],
    prefix: [
      entry('login', { entityId: 42 }),
      entry('game_state_change', { reason: 13 }),
      entry('position', { teleportId: 9 }), // backend position: NEVER replayed
      entry('chunk_batch_start'),
      entry('map_chunk', { x: 0, z: 0 }),
      entry('chunk_batch_finished')
    ],
    chunks: [entry('map_chunk', { x: 1, z: 0 })],
    blocks: [entry('block_update')],
    entities: [entry('entity_metadata', { entityId: 42 })],
    inventories: [entry('window_items', { windowId: 0 })],
    latest: [entry('health')],
    generic: [entry('sound_effect')]
  }
}

const POSE = { x: 2.5, y: 1.62, z: 3.5, yaw: 90, pitch: 10 }

test('replay order: config replay prefix, join prefix, synthesized position, warm domains', () => {
  const { frames } = synthAttach({ snapshot: freshSnapshot(), pose: POSE, teleportId: 0 })

  const names = frames.map(f => f.name)
  assert.deepEqual(names, [
    'registry_data',
    'select_known_packs',
    'login',
    'game_state_change',
    'position', // synthesized
    'chunk_batch_start',
    'map_chunk',
    'chunk_batch_finished',
    'map_chunk', // warm chunk domain
    'block_update',
    'entity_metadata',
    'window_items',
    'health',
    'sound_effect'
  ])

  // Exactly one position frame, synthesized at the current pose, with a fresh
  // proxy-owned teleportId.
  const positions = frames.filter(f => f.name === 'position')
  assert.equal(positions.length, 1)
  assert.equal(positions[0].synth, 'position')
  assert.equal(positions[0].packet.teleportId, 1)
  assert.equal(positions[0].packet.x, 2.5)
  assert.equal(positions[0].packet.y, 1.62)
  assert.equal(positions[0].packet.z, 3.5)
  assert.equal(positions[0].packet.yaw, 90)
  assert.equal(positions[0].packet.pitch, 10)
  assert.equal(frames.find(f => f.name === 'login').buffer.toString(), 'frame:login')
})

test('no replayed keep-alives, backend positions, or chat frames', () => {
  const shot = freshSnapshot()
  shot.prefix.push({ name: 'player_chat', buffer: b('chat'), data: {} })
  shot.prefix.push({ name: 'keep_alive', buffer: b('ka'), data: {} })
  shot.generic.push({ name: 'profileless_chat', buffer: b('pc'), data: {} })

  const { frames, counts } = synthAttach({ snapshot: shot, pose: POSE, teleportId: 0 })
  const names = frames.map(f => f.name)
  for (const name of ['keep_alive', 'player_chat', 'profileless_chat']) {
    assert.equal(names.filter(n => n === name).length, 0, name)
  }
  assert.equal(names.filter(n => n === 'position').length, 1) // only the synthesized one
  // skipped = config keep_alive + prefix position (of this snapshot) +
  // player_chat + prefix keep_alive + generic profileless_chat
  assert.equal(counts.skipped, 5) // cache should already have dropped these; synth double-checks
})

test('teleportId is monotonic across attaches (fresh per attach, never stale)', () => {
  const shot = freshSnapshot()
  const a = synthAttach({ snapshot: shot, pose: POSE, teleportId: 0 })
  const backPos = synthBackendPosition({
    backendPacket: { teleportId: 5, x: 8.5, y: 1.62, z: 8.5, yaw: 0, pitch: 0 },
    pose: POSE,
    teleportId: a.teleportId
  })
  const b2 = synthAttach({ snapshot: shot, pose: backPos.pose, teleportId: backPos.frame.packet.teleportId })

  assert.equal(b2.frames.find(f => f.name === 'position').packet.teleportId, 3)
  // Live synth of backend teleport follows a separate live path.
  assert.equal(backPos.frame.packet.x, 8.5)
  assert.deepEqual(backPos.pose, { x: 8.5, y: 1.62, z: 8.5, yaw: 0, pitch: 0 })
})

test('fallback: snapshot without chunk-bearing frames still synthesizes the pose', () => {
  const empty = {
    config: [], prefix: [{ name: 'login', buffer: b('login'), data: {} }],
    chunks: [], blocks: [], entities: [], inventories: [], latest: [], generic: []
  }
  const { frames } = synthAttach({ snapshot: empty, pose: POSE, teleportId: 7 })
  const last = frames.at(-1)
  assert.equal(last.name, 'position')
  assert.equal(last.packet.x, 2.5)
  assert.equal(last.packet.teleportId, 8)
})

// #1014: the square a replay's chunks live in is declared before the chunks.
//
// A client keeps one square of chunks: the centre it was told
// (`update_view_position`) and the radius (`update_view_distance`, or the view
// distance the play login carries). A chunk frame outside it is answered with
// "Ignoring chunk since it's not in the view range" and stored nowhere. The cache
// holds such chunks on purpose — its ring is the server's square plus one — and the
// declarations themselves are ordinary state, so they replayed in the last section,
// after every chunk the client would judge against them.
//
// A replayed frame reaches the client as bytes, so a fixture's buffer is the only
// thing the stream carries of it: each declaration names its own square.
const viewSnapshot = () => {
  const entry = (name, data = {}, text = name) => ({ name, buffer: Buffer.from('frame:' + text), data })
  return {
    config: [],
    prefix: [
      entry('login', { viewDistance: 4 }),
      entry('update_view_position', { chunkX: 0, chunkZ: 0 }, 'view:0,0'),
      entry('chunk_batch_start'),
      entry('map_chunk', { x: 0, z: 0 }, 'chunk:0,0'),
      entry('chunk_batch_finished')
    ],
    chunks: [entry('map_chunk', { x: 10, z: 10 }, 'chunk:10,10')],
    blocks: [],
    entities: [],
    inventories: [],
    latest: [],
    generic: [
      entry('update_view_distance', { viewDistance: 12 }, 'radius:12'),
      entry('update_view_position', { chunkX: 10, chunkZ: 10 }, 'view:10,10')
    ]
  }
}

test('#1014 a replay declares its view square before the chunks it holds', () => {
  const { frames } = synthAttach({ snapshot: viewSnapshot(), pose: POSE, teleportId: 0 })

  const names = frames.map(frame => frame.name)
  const firstChunk = names.findIndex(name => name === 'chunk_batch_start' || name === 'map_chunk')
  const centre = names.indexOf('update_view_position')
  const radius = names.indexOf('update_view_distance')
  assert.notEqual(firstChunk, -1, 'the fixture replays terrain')
  assert.notEqual(centre, -1, 'the replay still declares a centre')
  assert.notEqual(radius, -1, 'and a radius')
  assert.equal(centre < firstChunk, true, 'the centre arrives before the first chunk frame')
  assert.equal(radius < firstChunk, true, 'and so does the radius')
  // One statement, not one per place it was cached: a client keeps the last
  // statement it reads, and the one it read at login is a place the body left.
  assert.equal(names.filter(name => name === 'update_view_position').length, 1)
  assert.equal(names.filter(name => name === 'update_view_distance').length, 1)
  assert.equal(frames.find(frame => frame.name === 'update_view_position').buffer.toString(), 'frame:view:10,10',
    'the statement the client reads is the newest one the cache held')
  assert.equal(frames.find(frame => frame.name === 'update_view_distance').buffer.toString(), 'frame:radius:12')
  // The login still comes first: a play frame written before it is one the client
  // reads through the login table.
  assert.equal(names.indexOf('login') < centre, true)
})

test('#1014 the square stays where the sections put it when no play state is open', () => {
  // A snapshot with no login has no state a play frame may be written into, so the
  // declaration is left after the sections rather than moved in front of terrain
  // the client cannot read yet.
  const shot = {
    config: [],
    prefix: [],
    chunks: [{ name: 'map_chunk', buffer: b('chunk:0,0'), data: { x: 0, z: 0 } }],
    blocks: [],
    entities: [],
    inventories: [],
    latest: [],
    generic: [{ name: 'update_view_position', buffer: b('view:0,0'), data: { chunkX: 0, chunkZ: 0 } }]
  }
  const { frames } = synthAttach({ snapshot: shot, pose: POSE, teleportId: 0 })
  const names = frames.map(frame => frame.name)

  assert.equal(names.indexOf('update_view_position') > names.indexOf('map_chunk'), true)
})

// The names a replay must never carry, held to the set the plan demands. It is the one
// place `pong` is asserted: `replayFrames` never sees one (the cache drops it before a
// snapshot), so no fixture can cover it and a walk of the protocol would count a name
// that is not a clientbound play frame.
test('LEG_OWNED is exactly the never-replayed set the plan demands', () => {
  // The set is the policy's, and `LEG_OWNED` adds no name to it, so the equality
  // alone would compare the set with itself. The names the plan demands are held
  // against the policy: one of them leaving it is a frame a replay may carry.
  for (const name of ['keep_alive', 'position', 'player_chat', 'profileless_chat', 'hide_message', 'system_chat', 'ping', 'pong']) {
    assert.equal(NOT_REPLAYABLE.has(name), true, name)
  }
  assert.deepEqual([...LEG_OWNED].sort(), [...NOT_REPLAYABLE].sort())
})

// #1096: a replay can open a screen it has no way to close, so it withholds the start.
// `withholdUnclosedBatchStarts` says why the start goes and the finish is not invented.
// The cache here is the live lane's: it warmed by `forceWarm` because the backend never
// sent the finish.
test('#1096 a replay withholds a chunk batch start no finish closes', () => {
  const cache = createStateCache()
  cache.push('play', 'login', b('login'), { entityId: 42 })
  cache.push('play', 'game_state_change', b('game_state_change'), { reason: 13 })
  cache.push('play', 'chunk_batch_start', b('chunk_batch_start'))
  cache.push('play', 'map_chunk', b('join-chunk'), { x: 0, z: 0 })
  // The backend never sends the finish: the cache moves on by the fallback, which is
  // the right answer for the cache and no answer for the client.
  assert.deepEqual(cache.forceWarm(), { forced: true, warm: true })
  cache.push('play', 'map_chunk', b('warm-chunk'), { x: 1, z: 0 })

  const { frames, counts, sawBatchStart } = synthAttach({ snapshot: cache.snapshot(), pose: POSE, teleportId: 0 })
  const names = frames.map(frame => frame.name)

  assert.equal(sawBatchStart, false, 'the stream opened no batch')
  assert.equal(names.includes('chunk_batch_start'), false, 'no loading screen without an exit')
  assert.equal(names.filter(name => name === 'map_chunk').length, 2, 'the terrain still replays')
  assert.equal(names[names.indexOf('map_chunk') - 1], 'position',
    'the pose still lands in front of the first chunk frame')
  // login, game_state_change, two chunks: the start is the one frame withheld.
  assert.equal(counts.replayed, 4)

  // A start a finish closes stays: the batch the backend did end is the replay's to
  // replay. Only a start with no finish after it is withheld, including one that
  // trails a batch the backend finished.
  const closed = {
    config: [],
    prefix: [
      { name: 'login', buffer: b('login'), data: { entityId: 42 } },
      { name: 'chunk_batch_start', buffer: b('start-1') },
      { name: 'map_chunk', buffer: b('chunk-1'), data: { x: 0, z: 0 } },
      { name: 'chunk_batch_finished', buffer: b('finish-1') }
    ],
    chunks: [], blocks: [], entities: [], inventories: [], latest: [],
    generic: [{ name: 'chunk_batch_start', buffer: b('start-2') }]
  }
  const afterFinishAttach = synthAttach({ snapshot: closed, pose: POSE, teleportId: 0 })
  const afterFinish = afterFinishAttach.frames.map(frame => frame.name)
  assert.equal(afterFinishAttach.sawBatchStart, true, 'a batch the backend closed is the replay\'s to send')
  assert.equal(afterFinish.filter(name => name === 'chunk_batch_start').length, 1,
    'the closed batch keeps its start; the trailing one is withheld')
  assert.equal(afterFinish.includes('chunk_batch_finished'), true, 'and its finish is untouched')

  // Two starts and one finish: one batch is closed, the other screen was never closed by
  // the backend. The start the finish is left to close is the one that stays, so a client
  // opens exactly one screen and leaves it.
  const doubled = {
    config: [],
    prefix: [
      { name: 'login', buffer: b('login'), data: { entityId: 42 } },
      { name: 'chunk_batch_start', buffer: b('start-pinned') },
      { name: 'map_chunk', buffer: b('chunk-pinned'), data: { x: 0, z: 0 } }
    ],
    chunks: [], blocks: [], entities: [], inventories: [], latest: [],
    generic: [
      { name: 'chunk_batch_start', buffer: b('start-later') },
      { name: 'chunk_batch_finished', buffer: b('finish-later') }
    ]
  }
  const paired = synthAttach({ snapshot: doubled, pose: POSE, teleportId: 0 }).frames.map(frame => frame.name)
  assert.equal(paired.filter(name => name === 'chunk_batch_start').length, 1,
    'one screen opened: the start no finish closed is withheld')
  assert.equal(paired.indexOf('chunk_batch_start') < paired.indexOf('chunk_batch_finished'), true,
    'and the one kept is the start the finish closes')
})
