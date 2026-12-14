// #218: the attach record's counts, derived from the snapshot the replay is
// built from. Pure, so every derivation is proved without a socket: the merge
// order, the pre-warm prefix, the two spawn spellings, and the tab-list match.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replayFrames, synthAttach } from '../../src/core/join-synth.js'
import { REPLAY_DOMAINS, replaySummary } from '../../src/core/replay-summary.js'

const b = n => Buffer.from(`frame:${n}`)
const entry = (name, data = {}) => ({ name, buffer: b(name), data })
const POSE = { x: 2.5, y: 1.62, z: 3.5, yaw: 90, pitch: 10 }

const UUID_A = '11111111-1111-1111-1111-111111111111'
const UUID_B = '22222222-2222-2222-2222-222222222222'

function snapshot (overrides = {}) {
  return {
    config: [entry('registry_data')],
    prefix: [entry('login', { entityId: 42 }), entry('map_chunk', { x: 0, z: 0 })],
    chunks: [entry('map_chunk', { x: 1, z: 0 })],
    blocks: [entry('block_update')],
    entities: [],
    inventories: [entry('window_items', { windowId: 0 })],
    latest: [entry('update_health')],
    generic: [entry('sound_effect')],
    ...overrides
  }
}

const spawn = (entityId, extra = {}) => entry('spawn_entity', { entityId, objectUUID: UUID_A, ...extra })
// #1030: the held add, as the holder keeps it: the frame the backend sent, on the snapshot's
// own section.
const add = (...uuids) => entry('player_info', { action: { add_player: true }, data: uuids.map(uuid => ({ uuid })) })
const metadata = entityId => entry('entity_metadata', { entityId, metadata: [] })
const move = (entityId, seq) => ({ ...entry('rel_entity_move', { entityId }), seq })

// What the replay writes, minus its synthesized position, which is not a
// snapshot entry and has its own counter.
const replayed = (snapshot, options = {}) => synthAttach({ snapshot, pose: POSE, ...options }).counts.replayed
const domainTotal = summary => REPLAY_DOMAINS.reduce((sum, domain) => sum + summary.domains[domain], 0)

test('#1040 a declaration the replay restates is still counted where it lives', () => {
  // #1040: the replay states the pose's chunk instead of the cached centre, and the frame
  // it writes is a copy of the cache's entry, so membership in the replay cannot be
  // identity. The centre is the `latest` domain's (one frame per name, or per selector
  // where a name carries several, #1213), and that domain's count is what the attach
  // record reports.
  const centre = { ...entry('update_view_position', { chunkX: 10, chunkZ: 10 }), seq: 7 }
  const shot = snapshot({ latest: [centre], pose: { x: -20.5, y: 64, z: 40.5 } }) // chunk -2, 2
  const summary = replaySummary(shot)

  assert.equal(summary.domains.latest, 1, 'the restated frame is one frame, where it was cached')
  assert.equal(domainTotal(summary), replayed(shot), 'and the domains still sum to the replay')
  const stated = synthAttach({ snapshot: shot, pose: shot.pose, teleportId: 0 })
    .frames.find(frame => frame.name === 'update_view_position')
  assert.notEqual(stated.buffer, centre.buffer, 'the replay wrote its own bytes, so a copy is the case')
})

test('a body with a spawn beside it does not count as missing one', () => {
  const summary = replaySummary(snapshot({ entities: [spawn(99), metadata(99)] }))

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 0 })
})

test('metadata for an id with no spawn is counted, and names no body', () => {
  const shot = snapshot({ entities: [spawn(99), metadata(99), metadata(55)] })
  const summary = replaySummary(shot)

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 1 })
  // #1204: counted and not sent. The replay drops the frame the count names, so the two
  // readings of one snapshot agree about what the client received.
  assert.deepEqual(
    replayFrames(shot)
      .filter(frame => frame.name === 'entity_metadata')
      .map(frame => frame.data.entityId),
    [99],
    'the body with a spawn keeps its metadata, and the one without loses it'
  )
})

test('a spawn that arrives after its metadata does not clear the count', () => {
  // The stream's order, not membership of the snapshot: a metadata frame the replay reaches
  // before its body's spawn is one it withholds, so the count names it and the client is
  // never handed it.
  const summary = replaySummary(snapshot({ entities: [metadata(55), spawn(55)] }))

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 1 })
})

test('add_entity counts as a spawn, so its metadata is not reported missing one', () => {
  // #218: add_entity is the pre-rename spelling of spawn_entity, and counting
  // only spawn_entity would report a body that has a spawn as one without it.
  const summary = replaySummary(snapshot({ entities: [entry('add_entity', { entityId: 7 }), metadata(7)] }))

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 0 })
})

test('a pre-warm snapshot is read through the prefix, not the empty entity domain', () => {
  // Before warm the state cache files every entity frame into prefix, so the
  // entity domain is empty and reading it alone would report 0 whatever the
  // snapshot held.
  const preWarm = snapshot({
    prefix: [
      entry('login', { entityId: 42 }),
      spawn(99),
      metadata(99),
      metadata(55),
      entry('chunk_batch_finished')
    ],
    entities: [],
    chunks: [],
    blocks: [],
    inventories: [],
    latest: [],
    generic: []
  })
  const summary = replaySummary(preWarm)

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 1 })
})

test('the domains sum to what the replay writes', () => {
  // One reader for the order, so a section this counter forgets shows up here.
  const cases = {
    ordinary: snapshot(),
    entities: snapshot({ entities: [spawn(99), metadata(99), metadata(55)] }),
    merged: snapshot({
      entities: [spawn(99), metadata(99)],
      generic: [move(99, 1), entry('sound_effect'), move(99, 2)]
    }),
    preWarm: snapshot({ prefix: [entry('login', { entityId: 42 }), spawn(99), metadata(55)] }),
    // #1030: the held adds are not one of the cache's domains, and they are in the stream
    // the client is sent, so the sum has to name the section they travel on.
    players: snapshot({ entities: [spawn(99, { objectUUID: UUID_A })], players: [add(UUID_A)] }),
    // #1096: the replay withholds a batch start no finish closes, so the prefix count
    // must not name it either: the sum is what the client was told.
    withheldStart: snapshot({
      prefix: [entry('login', { entityId: 42 }), entry('chunk_batch_start'), entry('map_chunk', { x: 0, z: 0 })]
    }),
    empty: snapshot({ config: [], prefix: [], chunks: [], blocks: [], entities: [], inventories: [], latest: [], generic: [] })
  }

  for (const [label, value] of Object.entries(cases)) {
    assert.equal(domainTotal(replaySummary(value)), replayed(value), `${label}: domains sum to the replay's own count`)
    assert.equal(domainTotal(replaySummary(value, { includeConfig: false })), replayed(value, { includeConfig: false }),
      `${label}: and the same without the configuration prefix`)
  }
})

test('the configuration prefix is zero when the attach leaves it out', () => {
  const withConfig = replaySummary(snapshot())
  const without = replaySummary(snapshot(), { includeConfig: false })

  assert.equal(withConfig.domains.config, 1)
  assert.equal(without.domains.config, 0)
  assert.equal(domainTotal(without), replayed(snapshot(), { includeConfig: false }))
})

test('a frame a leg owns is not counted: it is never written to a client', () => {
  const dirty = snapshot({
    config: [entry('registry_data'), entry('keep_alive')],
    prefix: [entry('login', { entityId: 42 }), entry('position', { teleportId: 9 })]
  })
  const summary = replaySummary(dirty)

  assert.equal(summary.domains.config, 1)
  assert.equal(summary.domains.prefix, 1)
  assert.equal(domainTotal(summary), replayed(dirty))
})

// #1027: no attach stream announces a tab-list identity any more. player_info is
// a record per player uuid with an add and seven updates, so a replay from a
// bounded window handed the client an update whose add it had dropped: the client
// ignored it and then skipped the body that followed. The frame is live-only now
// (src/core/clientbound-policy.js), and the entry a client actually needs is the
// one the proxy writes per attach (#614, #618).
//
// A cached section can still hold the frame. One taken before this change does,
// and a test can build one, so these counts still say what the replay writes of
// it: nothing. The tab list is not zero any more, and it does not come from here:
// #1030 holds the backend's own ADD outside the cache and replays it with the body
// it belongs to, which is the `players` section and the two cases below.
test('#1027 a snapshot that holds player_info leaves the client no tab list', () => {
  const summary = replaySummary(snapshot({
    entities: [spawn(99, { objectUUID: UUID_A }), spawn(98, { objectUUID: UUID_B })],
    generic: [
      entry('player_info', { action: { add_player: true }, data: [{ uuid: UUID_A }, { uuid: UUID_B.toUpperCase() }] }),
      entry('player_info', { action: { update_latency: true }, data: [{ uuid: UUID_A }] })
    ]
  }))

  assert.equal(summary.players.info, 0)
  assert.equal(summary.players.bodies, 0)
  // The bodies are still counted, and the frame that names them is the spawn.
  assert.equal(summary.entities.replayed, 2)
})

test('a partial player_info update does not invent a listed identity', () => {
  // The frame that added it is not in the attach stream, so the client cannot
  // create the entry from this one.
  const summary = replaySummary(snapshot({
    generic: [entry('player_info', { action: { update_latency: true }, data: [{ uuid: UUID_A, latency: 20 }] })]
  }))

  assert.equal(summary.players.info, 0)
})

// #1030: the tab list a landing client is actually told about, and the body count beside
// it. These two numbers are the pair the ticket asked for: an add replayed without its body
// is one line and no player in the world, and a body replayed without its add is a body the
// client skips.
test('#1030 a replayed add is counted with the body it is the condition of', () => {
  const summary = replaySummary(snapshot({
    entities: [spawn(99, { objectUUID: UUID_A }), spawn(98, { objectUUID: UUID_B })],
    players: [add(UUID_A, UUID_B)]
  }))

  assert.equal(summary.domains.players, 1, 'one frame, two players: a frame is not split')
  assert.equal(summary.players.info, 2)
  assert.equal(summary.players.bodies, 2)
})

test('#1030 a spawn whose entry is missing is not counted as a player body', () => {
  // The entity domain is bounded and the holder is too, so one can outlive the other. A body
  // in the stream whose uuid no replayed add names is the body the client skips.
  const summary = replaySummary(snapshot({
    entities: [spawn(99, { objectUUID: UUID_A }), spawn(98, { objectUUID: UUID_B })],
    players: [add(UUID_A)]
  }))

  assert.equal(summary.entities.replayed, 2, 'both bodies are in the stream')
  assert.equal(summary.players.info, 1)
  assert.equal(summary.players.bodies, 1, 'and only the body whose entry was sent is one a player names')
})

test('#1030 a batched add announces a player the replay has no body for', () => {
  // A backend states its tab list in one frame, and the frame is replayed whole: the tab list
  // is the server's own, the bodies are the entity domain's, which is the pair a vanilla
  // server hands a joining client.
  const summary = replaySummary(snapshot({
    entities: [spawn(99, { objectUUID: UUID_A })],
    players: [add(UUID_A, UUID_B)]
  }))

  assert.equal(summary.players.info, 2, 'both players are on the tab list')
  assert.equal(summary.players.bodies, 1, 'and one of them has a body here')
})

test('a tab list with no player_info frame is empty, not absent', () => {
  const summary = replaySummary(snapshot({ entities: [spawn(99)] }))

  assert.deepEqual(summary.players, { info: 0, bodies: 0 })
})

test('a metadata frame with no decoded entity id is not attributed to anything', () => {
  // The ids are not recovered by decoding a payload here: an entry the leg
  // decoded without an id cannot be attributed, and counting it against an
  // unknown body would be a number nobody can act on.
  const summary = replaySummary(snapshot({
    entities: [entry('entity_metadata', { metadata: [] }), spawn(99), metadata(99)]
  }))

  assert.deepEqual(summary.entities, { replayed: 1, withoutSpawn: 0 })
})

test('an empty cache reports zeros rather than throwing', () => {
  const summary = replaySummary({})

  assert.deepEqual(summary.domains, {
    config: 0, prefix: 0, chunks: 0, blocks: 0, entities: 0, inventories: 0, latest: 0, generic: 0, players: 0
  })
  assert.deepEqual(summary.entities, { replayed: 0, withoutSpawn: 0 })
  assert.deepEqual(summary.players, { info: 0, bodies: 0 })
})

test('the summary leaves the snapshot exactly as it found it', () => {
  // The derivation measures; it must not change what the replay replays.
  const before = snapshot({
    entities: [spawn(99), metadata(99), metadata(55)],
    generic: [move(99, 1), entry('player_info', { action: {}, data: [{ uuid: UUID_A }] })]
  })
  const copy = JSON.parse(JSON.stringify(before))
  replaySummary(before)

  assert.deepEqual(JSON.parse(JSON.stringify(before)), copy)
})

test('the input guards name what is wrong', () => {
  assert.throws(() => replaySummary(null), /snapshot is required/)
  assert.throws(() => replaySummary({}, { includeConfig: 'no' }), /includeConfig must be a boolean/)
})
