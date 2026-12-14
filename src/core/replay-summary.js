// #218: what one attach stream carries, counted from the snapshot it is built
// from.
//
// The question that opened this arrived as a report: a player could not see
// another player after attaching. The state cache's entity domain keeps a
// bounded window (#213), so a body that spawned earlier has no `spawn_entity`
// left to send. The report read `player_info` as a keyed domain that behaves.
// It was in the generic ring, and it is not replayed at all since #1027, so
// `players.info` and `players.bodies` are zero and #1029 retires them. The
// predicted shape, present in the tab list and absent from the world, was
// testable, but nothing recorded what an attach stream contained, so the
// prediction could not be checked against production.
//
// This module is that measurement. It reads the same snapshot the attach stream
// is built from, through the same `replayFrames` reader, so the counts describe
// the frames the client receives and no second order exists to drift from it.
//
// Pure: in = snapshot, out = counts. No socket, no timer, and no frame passes
// through here. Nothing it computes can change what the client is sent.
//
// Every field it returns is a count. Byte sizes belong to `cache.stats()`,
// which measures what the state cache holds rather than what one attach sent.
//
// One function counts the sections and then walks the frames again, rather than
// counting in the single pass over `replayFrames`. Counting a section means
// counting what the snapshot holds in it that the replay carries, and a frame's
// section is not a property of the frame: the relative-move frames sit in `generic`
// and are sent with the entity domain. The walk answers the other question, which is what the client
// was told, in order. The test that the two agree (`domains` sums to what the
// replay writes) is what keeps them from drifting apart.

import { LEG_OWNED, PLAYER_ENTRY_SECTION, SPAWN_FRAMES, entityIdOf, replayFrames } from './join-synth.js'

// The snapshot sections, spelled as `snapshot()` in state-cache.js spells them.
// Counting per section does not need the attach stream's order, which
// `replayFrames` owns. This list is read only to know which keys to count, and
// the sum check in test/core/replay-summary.test.js holds it to the frames the
// replay actually writes.
//
// #1030: the `players` section is the held `player_info` adds, which are not a cache domain
// (the policy marks the frame not replayable, #1027) and do reach a client. Counting them
// under the section they travel on is what keeps the sum below true of the stream the client
// is sent rather than of the cache alone.
export const REPLAY_DOMAINS = Object.freeze([
  'config', 'prefix', 'chunks', 'blocks', 'entities', 'inventories', 'latest', 'generic',
  PLAYER_ENTRY_SECTION
])

const METADATA_FRAME = 'entity_metadata'
const TAB_LIST_FRAME = 'player_info'

// What one attach stream carries, per snapshot domain, and what it says about
// bodies.
//
//   domains[domain]     frames the attach stream carries from that section, with
//                       the frames a leg owns or the replay withholds excluded.
//                       Their sum is the number the replay writes minus its
//                       synthesized position, which is not a snapshot entry and
//                       has its own counter.
//   entities.replayed   distinct entity ids the attach stream gives a spawn.
//                       This is bodies where `domains` counts frames, and it is
//                       the number `players.bodies` is a subset of.
//   entities.withoutSpawn  metadata frames the snapshot held for an id with no spawn
//                       earlier in the same attach stream, which the replay withheld
//                       (#1204). Non-zero is #213's defect, measured at the join it is
//                       still visible at: the frame is no longer sent, so no client is
//                       told about a body it never saw appear. Before #1204 this counted
//                       frames the stream carried, and the stream carried them to a
//                       client that logs "Skipping Entity with id" and drops them.
//   players.info        distinct player UUIDs the replayed `player_info` frames
//                       announce, which is the tab list this client is told about.
//                       The frames are the held adds (#1030): #1027 keeps every
//                       update out of the replay. A backend states its tab list in
//                       one frame, so a replay announces more players than it has
//                       bodies for, exactly as a vanilla server does.
//   players.bodies      distinct spawned ids whose spawn carried one of those
//                       UUIDs, so a body for a player the tab list names.
//                       `players.info` minus this one is the tab list lines with
//                       no body in this replay. The other direction — a player
//                       body with no entry, which the client skips — cannot be
//                       counted here: it needs the entity type, and this module
//                       reads frame names and uuids only, for the reason
//                       join-synth selects an entry by uuid.
//                       `entities.replayed` is every body, mobs and items
//                       included, so it is not a player count and a subtraction
//                       against it does not answer that question.
//
// `withoutSpawn` walks the sections rather than `snapshot.entities` alone. A state
// cache that is not warm yet files every entity frame into `prefix`, so the entity
// domain is empty and the prefix holds both the spawn and the metadata. Reading the
// entity domain alone would report 0 for a pre-warm attach whatever it held.
//
// Since #1204 it counts the frames the replay withheld, not the frames it sent: the
// replay drops a body frame whose body the stream never creates (join-synth,
// `withholdUnspawnedBodies`), so the count is read from the snapshot and compared with
// what the replay carried. A metadata frame the snapshot holds and the stream does not
// carry is one the withhold took, and no other pass here drops that name — the batch of
// `chunk_batch_start`, the square, and the entries at the front all name other frames.
//
// A spawn frame with no decoded `entityId` cannot be attributed and is skipped.
// Every protocol version this product carries decodes `entityId` on both the
// entity frames and `entity_metadata`, so a skipped one means a hand-built
// fixture, not a production frame.
export function replaySummary (snapshot, { includeConfig = true } = {}) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('snapshot is required')
  if (typeof includeConfig !== 'boolean') throw new TypeError('includeConfig must be a boolean')

  // The frames the replay carries, read once, so the per-domain counts below cannot
  // describe a stream the replay withheld a frame from (#1096) or a section the caller
  // left out.
  const carriedFrames = replayFrames(snapshot, { includeConfig })
  const carried = carriedKeys(carriedFrames)
  // #1030: the section whose frames the policy marks not replayable and the replay carries
  // anyway; `synthAttach` exempts the same set.
  const held = new Set(snapshot[PLAYER_ENTRY_SECTION] ?? [])
  const domains = {}
  for (const domain of REPLAY_DOMAINS) {
    domains[domain] = domain === 'config' && !includeConfig
      ? 0
      : countReplayed(snapshot[domain], carried, held)
  }

  const spawned = new Set()
  const spawnUuid = new Map()
  const announced = new Set()

  // One pass, in attach-stream order, over the frames the client will receive.
  for (const frame of carriedFrames) {
    const name = frame?.name
    if (LEG_OWNED.has(name) && !held.has(frame)) continue
    const data = frame?.data
    if (SPAWN_FRAMES.has(name)) {
      const id = entityIdOf(data)
      if (id === null) continue
      spawned.add(id)
      const uuid = uuidOf(data?.objectUUID ?? data?.uuid)
      if (uuid !== null) spawnUuid.set(id, uuid)
      continue
    }
    if (name === TAB_LIST_FRAME) {
      trackTabList(announced, data)
    }
  }

  // #1204: the metadata frames the replay withheld. This is the defect the replay removes from
  // the wire, so it is read from the snapshot and not from the stream: a frame the client
  // received cannot be one of these any more. A metadata frame the snapshot holds and the stream
  // does not carry is one `withholdUnspawnedBodies` took — no other pass drops that name — and a
  // frame whose decoded id is absent cannot be attributed, so it is not counted either.
  let withoutSpawn = 0
  for (const domain of REPLAY_DOMAINS) {
    for (const entry of snapshot[domain] ?? []) {
      if (entry?.name !== METADATA_FRAME) continue
      if (carried.has(entry)) continue
      if (entityIdOf(entry?.data) === null) continue
      withoutSpawn++
    }
  }

  let bodies = 0
  for (const uuid of spawnUuid.values()) if (announced.has(uuid)) bodies++

  return {
    domains,
    entities: { replayed: spawned.size, withoutSpawn },
    players: { info: announced.size, bodies }
  }
}

// The frames one section contributes. A frame the replay does not carry is not one
// the client is told: a leg owns it, or the replay withheld it (#1096), and counting
// either would describe a stream that was not sent. Membership is the test; the walk
// above keeps the replay's own order and its duplicates.
function countReplayed (entries, carried, held) {
  if (!Array.isArray(entries)) return 0
  let count = 0
  for (const entry of entries) {
    if (!carried.has(entry)) continue
    if (LEG_OWNED.has(entry?.name) && !held.has(entry)) continue
    count++
  }
  return count
}

// #1040: which frames the replay carries, asked of a frame rather than of an object.
//
// Membership was identity, and one frame the replay sends is not the object the snapshot
// holds: `join-synth.restateViewCentre` returns a copy of a cached `update_view_position`
// with the coordinates the replay actually stated. Every entry the cache builds carries
// the capture sequence it landed in, and the copy carries it too, so a frame that has one
// is known by it. A hand-built fixture has none, and is known by the object it was given,
// which is the answer for a snapshot that was never a cache. Two sets rather than one, so
// no member of a set has to be compared with a member of another kind.
function carriedKeys (frames) {
  const bySeq = new Set()
  const byEntry = new Set()
  for (const frame of frames) {
    if (Number.isFinite(frame?.seq)) bySeq.add(frame.seq)
    else byEntry.add(frame)
  }
  return {
    has (entry) {
      return Number.isFinite(entry?.seq) ? bySeq.has(entry.seq) : byEntry.has(entry)
    }
  }
}

function uuidOf (value) {
  if (typeof value !== 'string' || value === '') return null
  return value.toLowerCase()
}

// The tab list as the frames leave it. The decoded shape is
// `{ action, data: [{ uuid, ... }] }` in every protocol version this product
// carries. A frame carries only the fields its action bit selects, and `uuid`
// is always one of them.
//
// An entry with `update_listed` set lists or unlists that identity, and a later
// frame wins. An entry without it lists the identity only when it carries
// `add_player`, because a partial update cannot create an entry a client never
// received, and this counts what the client is left with.
function trackTabList (listed, data) {
  if (!Array.isArray(data?.data)) return
  const adds = data?.action?.add_player === true
  for (const entry of data.data) {
    const uuid = uuidOf(entry?.uuid)
    if (uuid === null) continue
    if (typeof entry.listed === 'boolean' || typeof entry.listed === 'number') {
      if (entry.listed) listed.add(uuid)
      else listed.delete(uuid)
      continue
    }
    if (adds) listed.add(uuid)
  }
}
