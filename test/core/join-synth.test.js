// B1 target: join-synth ordered attach stream (pure).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { replayFrames, synthAttach, synthBackendPosition, LEG_OWNED } from '../../src/core/join-synth.js'
import { createStateCache } from '../../src/core/state-cache.js'
import { NOT_REPLAYABLE } from '../../src/core/clientbound-policy.js'
import { frameHeader } from '../../src/core/frame-header.js'
import { chunkBoundFor, viewSquareHolds } from '../../src/core/client-settings.js'

const VERSION = '26.1'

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
// thing the stream carries of it: each declaration names its own square. The two
// declarations are the exception #1040 made: the replay reads the centre's bytes to
// restate it, so they are encoded by the protocol library and read back with
// `frameHeader`, which is the reader the leg decides a chunk with.
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })
const squareFrame = (name, params) => playWriter.createPacketBuffer({ name, params })
const centreOf = frames => frameHeader('update_view_position',
  frames.find(frame => frame.name === 'update_view_position').buffer)
const radiusOf = frames => frameHeader('update_view_distance',
  frames.find(frame => frame.name === 'update_view_distance').buffer)

const viewSnapshot = () => {
  const entry = (name, data = {}, text = name) => ({ name, buffer: Buffer.from('frame:' + text), data })
  const centre = (chunkX, chunkZ) => ({
    name: 'update_view_position',
    buffer: squareFrame('update_view_position', { chunkX, chunkZ }),
    data: { chunkX, chunkZ }
  })
  return {
    config: [],
    prefix: [
      entry('login', { viewDistance: 4 }),
      centre(0, 0),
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
      { name: 'update_view_distance', buffer: squareFrame('update_view_distance', { viewDistance: 12 }), data: { viewDistance: 12 } },
      centre(10, 10)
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
  // The ring states no square in this fixture (no backend raised it), so the radius is the
  // one the cache holds: the ring wins only where it has a square to state (#1132).
  assert.equal(radiusOf(frames).radius, 12,
    'a snapshot with no ring square keeps the radius the backend stated')
  // The login still comes first: a play frame written before it is one the client
  // reads through the login table.
  assert.equal(names.indexOf('login') < centre, true)
})

test('#1040 the centre a replay states is the chunk the body is in', () => {
  // The cache's newest centre is where the body stood when the backend said so, and a
  // session outlives that backend: the pose is where the proxy put the client and where
  // the terrain it is handed comes from. A client that kept the cached centre would
  // answer every chunk it needs with "Ignoring chunk since it's not in the view range".
  const moved = { x: -20.5, y: 64, z: 40.5, yaw: 0, pitch: 0 } // chunk -2, 2
  const { frames } = synthAttach({ snapshot: viewSnapshot(), pose: moved, teleportId: 0 })

  assert.deepEqual(centreOf(frames), { kind: 'view_centre', x: -2, z: 2 },
    'the square the client keeps is the one its chunks are in')
})

test('#1040 a replay whose cache already states the pose square keeps the backend bytes', () => {
  // The ordinary attach: the body stands where the backend last said it did, and the
  // frame replayed is the backend's own, byte for byte.
  const snapshot = viewSnapshot()
  const cached = snapshot.generic.at(-1)
  const atCached = { x: 10 * 16 + 4.5, y: 64, z: 10 * 16 + 3.5, yaw: 0, pitch: 0 }
  const { frames } = synthAttach({ snapshot, pose: atCached, teleportId: 0 })
  const centre = frames.find(frame => frame.name === 'update_view_position')

  assert.equal(centre.buffer, cached.buffer, 'the statement is the backend\'s, not a re-encoding of it')
  assert.deepEqual(centreOf(frames), { kind: 'view_centre', x: 10, z: 10 })
})

test('#1040 a snapshot with no square declaration replays the same frames whatever the pose', () => {
  // Nothing on the wire states a square, so there is nothing to reconcile and nothing is
  // added: a lane whose backend never declares one delivers exactly what it did before.
  const one = synthAttach({ snapshot: freshSnapshot(), pose: POSE, teleportId: 0 }).frames
  const other = synthAttach({
    snapshot: freshSnapshot(),
    pose: { x: -999.5, y: 64, z: 51.5, yaw: 0, pitch: 0 },
    teleportId: 0
  }).frames

  assert.deepEqual(one.map(frame => frame.name), other.map(frame => frame.name))
  assert.equal(one.some(frame => frame.name === 'update_view_position'), false)
  assert.equal(other.some(frame => frame.name === 'update_view_position'), false)
})

test('#1040 a restated centre is the frame the client reads, in both versions', () => {
  // The replay writes these bytes itself, so the protocol library reads them back for
  // both versions this tree speaks. `frameHeader` is the reader that says where the two
  // coordinates are, and a misreading shared with it would pass a test that used it here.
  const pose = { x: -20.5, y: 64, z: 40.5, yaw: 0, pitch: 0 } // chunk -2, 2
  for (const version of ['26.1', '26.2']) {
    const writer = mc.createSerializer({ state: 'play', isServer: true, version })
    const parser = mc.createDeserializer({ state: 'play', isServer: false, version, noErrorLogging: true })
    const snapshot = {
      config: [],
      prefix: [
        // A login is a name here: it is what makes the square a play state can be
        // written into, and this test reads the declaration's bytes, not this frame's.
        { name: 'login', buffer: Buffer.from('frame:login'), data: {} },
        {
          name: 'update_view_position',
          buffer: writer.createPacketBuffer({ name: 'update_view_position', params: { chunkX: 10, chunkZ: 10 } }),
          data: { chunkX: 10, chunkZ: 10 }
        }
      ],
      chunks: [], blocks: [], entities: [], inventories: [], latest: [], generic: []
    }
    const { frames } = synthAttach({ snapshot, pose, teleportId: 0 })
    const centre = frames.find(frame => frame.name === 'update_view_position')
    const parsed = parser.parsePacketBuffer(centre.buffer)

    assert.equal(parsed.data.name, 'update_view_position', version + ': one frame, its own id')
    assert.equal(parsed.metadata.size, centre.buffer.length, version + ': the frame consumed every byte it wrote')
    assert.deepEqual(parsed.data.params, { chunkX: -2, chunkZ: 2 }, version + ': the square the chunks are in')
  }
})

test('#1040 the parity expectation takes the square from the snapshot\'s own pose', () => {
  // `state-parity.snapshotFrames` builds the expectation from `replayFrames`, and the cut
  // the core publishes carries the snapshot and the pose as two fields it spreads
  // together. One reader, so the expectation cannot meet a stream it disagrees with.
  const shot = { ...viewSnapshot(), pose: { x: -40.5, y: 64, z: 40.5 } } // chunk -3, 2
  const frames = replayFrames(shot)

  assert.deepEqual(centreOf(frames), { kind: 'view_centre', x: -3, z: 2 })
})

// #1132: the radius is reconciled the way the centre is, and with the same kind of fact.
//
// `update_view_distance` is ordinary cached state, so the newest one replays, and it is one
// statement about one square. The chunks the replay hands over are not that statement's alone:
// the cache's chunk bound is sized from a play login and raised to the largest a session's
// backends named, so the terrain the cache holds can be wider than the square the newest
// statement describes. A client that kept the narrower square answers terrain it is given with
// "Ignoring chunk since it's not in the view range" and stores none of it.
//
// The fixture is that shape: one session whose login sized the bound for 12, holding terrain out
// to chunk 6, whose newest `update_view_distance` states 4. The pose is in chunk (0, 0), so the
// chunk at (6, 0) is what the two answers disagree about.
const ringSquareCache = (cachedViewDistance, ringViewDistance) => {
  const cache = createStateCache({ maxChunks: 4 })
  cache.raiseChunkBound(chunkBoundFor(ringViewDistance))
  cache.push('play', 'login', b('login'), { entityId: 42, viewDistance: ringViewDistance })
  cache.push('play', 'chunk_batch_finished', b('chunk_batch_finished'))
  cache.push('play', 'update_view_position', squareFrame('update_view_position', { chunkX: 3, chunkZ: 3 }),
    { chunkX: 3, chunkZ: 3 })
  cache.push('play', 'update_view_distance', squareFrame('update_view_distance', { viewDistance: cachedViewDistance }),
    { viewDistance: cachedViewDistance })
  cache.push('play', 'map_chunk', b('chunk:6,0'), { x: 6, z: 0 })
  return cache
}

test('#1132 a replay states the radius the terrain was captured in, not the narrower one it was told', () => {
  const { frames } = synthAttach({ snapshot: ringSquareCache(4, 12).snapshot(), pose: POSE, teleportId: 0 })
  const declared = radiusOf(frames)

  assert.equal(declared.radius, 12, 'the wider square wins, because the chunks are inside it')
  assert.equal(frames.filter(frame => frame.name === 'update_view_distance').length, 1,
    'one statement, hoisted in front of the chunks like the centre #1040 restates')
  // The reason the number matters: this is the terrain the replay hands the client, and a
  // client judges it by the square it was told.
  assert.equal(viewSquareHolds({ x: 0, z: 0, radius: declared.radius }, 6, 0), true,
    'the terrain the replay carries is inside the square it states')
})

test('#1132 a statement larger than the bound is not lowered, because it is where the chunks are', () => {
  // The other direction, and the reason the rule is the larger of the two numbers rather than the
  // bound. `update_view_distance` is not what sizes the bound, so a backend can state a square its
  // own play login never named, and its chunks arrive inside that square. Lowering the statement to
  // the bound would put terrain the replay is holding outside the square it declares.
  const { frames } = synthAttach({ snapshot: ringSquareCache(12, 4).snapshot(), pose: POSE, teleportId: 0 })

  assert.equal(radiusOf(frames).radius, 12, 'the larger of the two wins')
})

test('#1132 the configured ceiling is not a square, so a statement inside it is not lowered', () => {
  // The regression this rule exists to avoid, at the shape production runs: the cache is created
  // with the default bound, which is larger than any square a login names, and a backend then states
  // a square above its own login. Reading the ceiling as a square would lower every one of them.
  const cache = createStateCache()
  cache.raiseChunkBound(chunkBoundFor(4))
  cache.push('play', 'login', b('login'), { entityId: 42, viewDistance: 4 })
  cache.push('play', 'chunk_batch_finished', b('chunk_batch_finished'))
  cache.push('play', 'update_view_distance', squareFrame('update_view_distance', { viewDistance: 12 }),
    { viewDistance: 12 })
  for (let x = 0; x <= 12; x++) cache.push('play', 'map_chunk', b('chunk:' + x), { x, z: 0 })

  const { frames } = synthAttach({ snapshot: cache.snapshot(), pose: POSE, teleportId: 0 })
  const radius = radiusOf(frames).radius
  const chunks = frames.filter(frame => frame.name === 'map_chunk').map(frame => cache.snapshot().chunks
    .find(entry => entry.buffer.equals(frame.buffer)).data)

  assert.ok(radius >= 12, 'the statement the serving backend made is not lowered to its own login')
  assert.equal(chunks.filter(chunk => !viewSquareHolds({ x: 0, z: 0, radius }, chunk.x, chunk.z)).length, 0,
    'so every chunk the replay hands over is inside the square it declares')
})

test('#1132 a lane whose only square statement is the play login keeps that login\'s radius', () => {
  // The residual #1132 leaves, pinned as a decision rather than left to an accident. Where the cache
  // holds no `update_view_distance`, the replay invents none, because the login the replay carries
  // belongs to the backend serving this client -- a cache is reset before a new backend's play login
  // -- and the square that login states is the one the live stream fills.
  const cache = createStateCache()
  cache.raiseChunkBound(chunkBoundFor(12))
  cache.reset()
  // A real session does both on one backend login: the composition root raises the bound from the
  // same packet it then pushes (`applyBackendViewDistance`).
  cache.raiseChunkBound(chunkBoundFor(4))
  cache.push('play', 'login', b('login'), { entityId: 42, viewDistance: 4 })
  cache.push('play', 'chunk_batch_finished', b('chunk_batch_finished'))
  cache.push('play', 'map_chunk', b('chunk:0,0'), { x: 0, z: 0 })

  const snapshot = cache.snapshot()
  const { frames } = synthAttach({ snapshot, pose: POSE, teleportId: 0 })

  // The previous session's square went with its chunks, so the snapshot states this session's.
  assert.equal(snapshot.viewRadius, 4, 'the square is the one the serving login stated')
  assert.equal(frames.some(frame => frame.name === 'update_view_distance'), false,
    'a lane that never sent one is not given one')
  assert.equal(frames.find(frame => frame.name === 'login').buffer.toString(), 'frame:login',
    'and the login it does carry is the one serving this client, its radius untouched')
})

test('#1132 a snapshot with no ring square leaves the cached radius alone', () => {
  // The ring states no square when it is too small to hold one (a configured bound under a
  // square plus ring), and then the replay has nothing to reconcile the radius with: the
  // backend's own statement replays as it was captured, as it did before #1132.
  const shot = viewSnapshot()
  shot.viewRadius = null
  const { frames } = synthAttach({ snapshot: shot, pose: POSE, teleportId: 0 })

  assert.equal(radiusOf(frames).radius, 12, 'the newest cached statement, untouched')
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

// --- #1030: the add a player's spawn depends on ---
//
// A vanilla client refuses a `spawn_entity` whose entity is a player until it holds that
// player's `player_info` entry: "Server attempted to add player prior to sending player
// info", and the entity is skipped, so the world has no players in it. The cache replays
// the spawn from its entity domain and may not replay the entry (#1027), so the add arrives
// from its own holder and travels on the snapshot's `players` section.
//
// These cases read the stream the way the client reads it. `synthAttach` writes a buffer
// and drops the decoded fields, so the fixture's bytes carry the packet: a client decodes
// what it was sent, and reading `snapshot` again here would compare the snapshot with
// itself.

const PLAYER_A = '9e71febf-0000-4000-8000-0000000000a1'
const PLAYER_B = '9e71febf-0000-4000-8000-0000000000b2'

// A frame whose bytes decode to its own packet, so a case can read what the client was sent.
const wire = (name, data) => ({ name, buffer: Buffer.from(name + ' ' + JSON.stringify(data)), data })

// The four fields a `player_info` frame states here: the add, and the tab list line the
// backend gave with it.
const addPlayer = (uuid, name = 'Standing') => wire('player_info', {
  action: { add_player: true, update_listed: true },
  data: [{ uuid, player: { name } }]
})

// A warm cache holding one body's spawn, built rather than hand-written so the case runs on
// the domains the replay actually reads (the entity domain, and the warm marker).
function warmCacheWith (frames) {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', b('marker'), {})
  for (const [name, buffer, data] of frames) cache.push('play', name, buffer, data)
  return cache
}

function spawnPlayer (entityId, uuid) {
  return ['spawn_entity', wire('spawn_entity', { entityId, objectUUID: uuid, type: 156 }).buffer,
    { entityId, objectUUID: uuid, type: 156 }]
}

// The client's own read of the attach stream: the uuids it holds an entry for, and the
// bodies it was told about, each with or without an entry behind it. A body in `skipped` is
// a body the client refuses to place.
function clientRead (frames) {
  const held = new Set()
  const placed = []
  const skipped = []
  for (const frame of frames) {
    if (frame.name !== 'player_info' && frame.name !== 'spawn_entity') continue
    if (!Buffer.isBuffer(frame.buffer)) continue
    const packet = JSON.parse(String(frame.buffer).slice(frame.name.length + 1))
    if (frame.name === 'player_info') {
      for (const entry of packet.data ?? []) held.add(entry.uuid)
      continue
    }
    if (packet.objectUUID === undefined) continue
    if (held.has(packet.objectUUID)) placed.push(packet.objectUUID)
    else skipped.push(packet.objectUUID)
  }
  return { held, placed, skipped }
}

test('#1030 a replayed player spawn is preceded by the add it depends on', () => {
  const cache = warmCacheWith([spawnPlayer(77, PLAYER_A)])
  const snapshot = { ...cache.snapshot(), players: [addPlayer(PLAYER_A)] }

  const { frames } = synthAttach({ snapshot, pose: POSE, teleportId: 0 })
  const read = clientRead(frames)

  assert.deepEqual(read.skipped, [], 'a player body the client would skip')
  assert.deepEqual(read.placed, [PLAYER_A], 'the body is in the world because its entry came first')
  const addAt = frames.findIndex(frame => frame.name === 'player_info')
  const spawnAt = frames.findIndex(frame => frame.name === 'spawn_entity')
  assert.notEqual(addAt, -1, 'the entry is in the stream at all')
  assert.equal(addAt < spawnAt, true, 'and it is in front of the body it is the condition of')
  // The backend's bytes, not a frame this tree rebuilt: the name and the tab list flag
  // travel with the add it sent, and the proxy authors neither.
  assert.deepEqual(JSON.parse(String(frames[addAt].buffer).slice('player_info '.length)),
    { action: { add_player: true, update_listed: true }, data: [{ uuid: PLAYER_A, player: { name: 'Standing' } }] })
})

test('#1030 a held add with no body in the replay is not replayed', () => {
  // The entity domain is bounded, so a session long enough can drop a body it once held. A
  // tab list line for a player whose spawn is gone is the mirror of the defect: present in
  // the tab list, absent from the world. The pair goes together or neither does.
  const cache = warmCacheWith([spawnPlayer(77, PLAYER_A)])
  const snapshot = { ...cache.snapshot(), players: [addPlayer(PLAYER_A), addPlayer(PLAYER_B)] }

  const { frames } = synthAttach({ snapshot, pose: POSE, teleportId: 0 })

  assert.deepEqual([...clientRead(frames).held], [PLAYER_A], 'A is announced because its body is here, B is not')
})

test('#1030 the adds keep the order the backend sent them in, ahead of the first body', () => {
  const cache = warmCacheWith([spawnPlayer(77, PLAYER_A), spawnPlayer(78, PLAYER_B)])
  const snapshot = { ...cache.snapshot(), players: [addPlayer(PLAYER_A), addPlayer(PLAYER_B)] }

  const { frames } = synthAttach({ snapshot, pose: POSE, teleportId: 0 })
  const names = frames.map(frame => frame.name)

  assert.equal(names.filter(name => name === 'player_info').length, 2)
  assert.equal(names.lastIndexOf('player_info') < names.indexOf('spawn_entity'), true,
    'both entries precede the first body: an add before its update is the opposite order to the crash')
  assert.deepEqual([...clientRead(frames).held], [PLAYER_A, PLAYER_B])
})

test('#1030 an add and a body in the pre-warm prefix are still ordered', () => {
  // Before warm the cache files an entity frame into the join prefix, so the body can be
  // anywhere in the stream. The add belongs in front of it wherever it is.
  const preWarm = {
    config: [],
    prefix: [
      { name: 'login', buffer: b('login'), data: { entityId: 42 } },
      wire('spawn_entity', { entityId: 77, objectUUID: PLAYER_A, type: 156 })
    ],
    chunks: [], blocks: [], entities: [], inventories: [], latest: [], generic: [],
    players: [addPlayer(PLAYER_A)]
  }

  const { frames } = synthAttach({ snapshot: preWarm, pose: POSE, teleportId: 0 })

  assert.deepEqual(clientRead(frames).skipped, [])
  assert.deepEqual(clientRead(frames).placed, [PLAYER_A])
})

test('#1027 still holds: a player_info frame in a cached section is not replayed', () => {
  // The exemption is the section and not the name. A frame a cached domain carries is one
  // the policy marks not replayable, and a replayed update with no add behind it is what
  // disconnects a client.
  const shot = freshSnapshot()
  shot.entities.push(wire('spawn_entity', { entityId: 77, objectUUID: PLAYER_A }))
  shot.generic.push({
    name: 'player_info',
    buffer: b('cache-update'),
    data: { action: { update_latency: true }, data: [{ uuid: PLAYER_A }] }
  })
  shot.players = [addPlayer(PLAYER_A)]

  const { frames } = synthAttach({ snapshot: shot, pose: POSE, teleportId: 0 })
  const adds = frames.filter(frame => frame.name === 'player_info')

  assert.equal(adds.length, 1, 'only the held add')
  assert.equal(adds[0].buffer, shot.players[0].buffer, 'and it is the holder\'s own bytes, not a rebuilt frame')
})

// #1204: a body frame for a body the replay never spawns.
//
// The live backend sends `entity_metadata` for an entity whose spawn the cache no longer holds
// (its entity ring is bounded, #213) and for one this session never saw appear. A replay that
// carries such a frame hands the client a line it can only log — "Skipping Entity with id" —
// and drops it, which is the class #1201's audit walks and #1204's whole-run walk found on the
// second attach of the offline rung.
//
// The rule is the one every other withholding pass here states: a frame whose record the stream
// never creates is not replayed. The body the login names is a body the client has, and a body a
// spawn creates is one too, so only the frames naming neither are withheld.
test('#1204 the replay withholds a body frame for a body it never spawns', () => {
  const entry = (name, data = {}) => ({ name, buffer: b(name), data })
  const snapshot = {
    config: [],
    prefix: [entry('login', { entityId: 42 }), entry('spawn_entity', { entityId: 7 })],
    chunks: [],
    blocks: [],
    entities: [
      entry('entity_metadata', { entityId: 7 }),
      entry('entity_metadata', { entityId: 55 }),
      entry('entity_teleport', { entityId: 42 })
    ],
    inventories: [],
    latest: [],
    generic: [entry('rel_entity_move', { entityId: 99 })]
  }

  assert.deepEqual(
    replayFrames(snapshot).map(frame => [frame.name, frame.data?.entityId ?? null]),
    [
      ['login', 42],
      ['spawn_entity', 7],
      ['entity_metadata', 7],
      ['entity_teleport', 42]
    ],
    'the body the login names and the body a spawn creates keep their frames; the two bodies the stream never created lose theirs'
  )
})
