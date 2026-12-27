// B1 monoplayer core: pure attach-stream synthesis from a state-cache snapshot.
//
// Produces the ordered clientbound attach stream a reattaching client receives:
//   1. configuration replay prefix (per-leg keep-alives/pings already stripped
//      by the cache; join-synth strips them again defensively)
//   2. the join prefix in capture order (login/game_state/chunks), bytes unchanged
//   3. ONE synthesized position at the current pose, injected before the first
//      chunk frame (spike semantics); a fresh teleportId is issued
//      per attach and is owned by the proxy, never replayed from the prefix
//   4. warm-state domains in snapshot order (chunks, blocks, entities,
//      inventories, latest, generic), except that a generic frame carrying a
//      body's state replays with the entity state in capture order
//      (`ENTITY_GENERIC_FRAMES`, `replayFrames`)
//   5. the held `player_info` adds, in front of the first body the replay carries:
//      a client skips a player's spawn until it holds that player's entry, so the
//      pair travels together or neither does (`PLAYER_ENTRY_SECTION`, #1030)
//
// A `chunk_batch_start` that no later `chunk_batch_finished` closes is withheld,
// wherever a section put it (#1096): the start is the client's loading screen, the
// live backend never sends the finish, and a replay must not open a screen it cannot
// dismiss.
//
// A frame about one body whose body this stream never creates is withheld too (#1204):
// the client resolves the id, finds nothing, and logs "Skipping Entity with id". The
// bodies a stream creates are the login's own and every spawn it carries, which is the
// same rule as the batch's — a frame whose record the stream never made is not replayed.
// The set of frames that means is stated beside the set, with the frames it leaves out and
// why, because "every frame about a body" is a wider claim than this module makes.
//
// Never replayed, by cache and (defensively) here: frames the clientbound
// policy marks not replayable — per-leg mechanics, live-only chat, and blocked
// connection control (transfer, cookies, dialogs, kick). A replayed transfer
// would tell a later client to leave the proxy, and a replayed chat frame
// breaks the per-connection message index. `player_info` is on that list since
// #1027, and its one exception is the `players` section below: the entry a body's
// spawn depends on, held outside the cache and replayed by this module.
//
// Purity: in = snapshot + pose, out = ordered frames. Buffers pass through.

import { NOT_REPLAYABLE } from './clientbound-policy.js'
import { chunkOfBlock, decodeVarInt, encodeVarInt } from './client-settings.js'
import { frameHeader } from './frame-header.js'

export const LEG_OWNED = new Set([
  ...NOT_REPLAYABLE
])

const POSITION_PACKET_DEFAULTS = Object.freeze({
  dx: 0,
  dy: 0,
  dz: 0,
  flags: 0
})

// The sections a replay covers. `replayFrames` is the only reader, so no second
// list of this order exists to drift from it.
const REPLAY_SECTIONS = Object.freeze([
  'config', 'prefix', 'chunks', 'blocks', 'entities', 'inventories', 'latest', 'generic'
])

// #1014: the two frames that state which square of chunks the client keeps, and the
// frames a chunk arrives around.
//
// A client keeps one square: the centre it was last told (`update_view_position`)
// and the radius (`update_view_distance`, or the play login's own view distance).
// Every chunk frame outside it is answered with "Ignoring chunk since it's not in
// the view range" and stored nowhere.
//
// Until this rule existed, the two statements replayed in the `generic` section,
// which is the last one: a client read every chunk in the replay, then learned which
// square those chunks were supposed to be in. The cache made that worse rather than
// better, because its ring is the server's square plus one and holds the trailing
// rows of a body that moved, and the join prefix holds the square the body joined in
// for as long as the session lives.
//
// So the replay states the square at the one point it states the pose, before the
// first chunk. A client then reads the terrain it is given against the square it was
// given, which is the only pairing either of them can be right about.
//
// #1040: and the centre it states is the pose's chunk, because a session outlives the
// backend that stated the square. The rule and its reason are `restateViewCentre`.
//
// #1132: and the radius it states is the ring's, by the same rule read the other way. Both
// numbers a client keeps are statements a backend made, and both can outlive the backend
// that made them; both are reconciled with the thing that measures the chunks this replay
// is actually built around, which is the pose for the centre and the ring for the radius.
// The rule and its reason are `restateViewRadius`.
export const VIEW_CENTRE_FRAME = 'update_view_position'
export const VIEW_RADIUS_FRAME = 'update_view_distance'

// The pair that opens and closes a chunk batch (#1096).
const BATCH_START_FRAME = 'chunk_batch_start'
const BATCH_FINISHED_FRAME = 'chunk_batch_finished'

// #1030: the section a replay reads the held `player_info` adds from, and the frames that
// tell a client a body exists.
//
// The section is not one of the cache's domains and not one of `REPLAY_SECTIONS`: the
// clientbound policy marks the frame not replayable (#1027), and the holder outside the cache
// (pending-player-info.js) supplies it. Its position is not a section's either — an add
// belongs in front of the body it is the condition of, wherever that body landed.
//
// `add_entity` is the pre-rename spelling of `spawn_entity` and is what the older fakes and
// fixtures send. Two readers count a body from this set — the placement below and
// replay-summary's `entities.replayed` — and either would report a body as one with no spawn,
// or leave it without its add, if it knew only the newer spelling (#218).
export const PLAYER_ENTRY_SECTION = 'players'
export const SPAWN_FRAMES = new Set(['spawn_entity', 'add_entity'])

// A uuid as a comparison key. A decoded frame, a holder's own read, and a snapshot a test
// builds spell the same player with and without hyphens and in either case, and none of
// those is a different player.
function playerKey (value) {
  return typeof value === 'string' && value !== '' ? value.replace(/-/g, '').toLowerCase() : null
}

// The player uuids one `player_info` frame names, in the order it names them, as comparison
// keys. The holder that keeps the frame (pending-player-info.js) and the replay that places
// it both need this, and neither may spell it twice: a frame lists several players, and the
// uuid is the only field every action of the family carries.
export function playerUuids (data) {
  const entries = Array.isArray(data?.data) ? data.data : []
  const keys = []
  for (const entry of entries) {
    const key = playerKey(entry?.uuid)
    if (key !== null && !keys.includes(key)) keys.push(key)
  }
  return keys
}

// The frames a chunk's terrain or light arrives with, in the order the client reads
// them. The declaration goes in front of the first one.
const CHUNK_BEARING = new Set([BATCH_START_FRAME, 'map_chunk', 'update_light'])

// #1096: a chunk batch opens a loading screen, and only its finish closes it.
//
// A vanilla client shows "Loading terrain" from `chunk_batch_start` until
// `chunk_batch_finished`. The live backend never sends the finish — the note on the
// cache's `forceWarm` records it — so a body that warmed on that fallback holds a
// start with nothing to close it. The cache moving on to its warm domains is the
// right answer for the cache and no answer for the client: a replay that carried the
// start would hand the landing client a screen no later frame can leave.
//
// So the replay withholds every start that no later finish is left to close. A client
// that never enters the screen never waits, and the terrain that follows loads as
// ordinary state.
//
// The frame is withheld rather than closed with an invented finish, because the two
// frames cannot be invented alike. The start carries no fields, so dropping it states
// nothing false. The finish carries a `batchSize`, which only the backend can state: a
// cached finish is replayed as it was received, count included, because a replay relays
// the backend's numbers and never authors one. An invented one would make the proxy
// speak for a batch the backend never sent.
//
// The line is ownership of the number, not authorship (#1040): the proxy authors the
// facts it owns — the position it puts a client at, the teleport id it mints, the
// spectator mode it writes — and relays every number only the backend can state. A
// chunk centre is the proxy's to state, because the proxy decided which chunks a client
// is handed (`restateViewCentre`).
//
// The mirror case is left alone: a finish the ring kept after its start was evicted
// replays as an orphan. A client with no screen open has nothing to close, and a
// withheld finish can break nothing while an invented one can.
//
// The walk is backwards so each start is paired with the nearest finish after it. A
// stream can hold two starts and one finish — a start pinned before the warm, then a
// whole batch after it — and only the second start has a finish left to close it.
function withholdUnclosedBatchStarts (frames) {
  const kept = []
  let openFinishes = 0
  for (let index = frames.length - 1; index >= 0; index--) {
    const frame = frames[index]
    if (frame?.name === BATCH_FINISHED_FRAME) {
      openFinishes++
      kept.push(frame)
      continue
    }
    if (frame?.name === BATCH_START_FRAME) {
      if (openFinishes === 0) continue
      openFinishes--
    }
    kept.push(frame)
  }
  return kept.reverse()
}

// #1030: the adds, in front of the first body they are the condition of.
//
// A vanilla client refuses a `spawn_entity` whose entity is a player until it holds that
// player's `player_info` entry, and skips the entity — "Server attempted to add player
// prior to sending player info". The entry cannot replay from the cache (#1027), so it
// arrives on `PLAYER_ENTRY_SECTION` from the holder that kept it.
//
// The set is chosen by uuid and never by the entity type. `type` is protocol data that
// moves between the two versions this tree speaks (see `PLAYER_ENTITY_TYPES` in
// virtual-players.js, which takes it as an input for that reason), and a holder only ever
// holds player uuids, so a spawn that names one is a player's spawn and a spawn that names
// none needs no entry.
//
// The selection is per frame, and a frame is replayed whole. A backend usually states its
// whole tab list in one add, so a frame that names one player with a body in this replay
// announces every player it names, bodies or not. That is what a vanilla client's tab list
// is: the server's player list, beside the bodies in tracking range, which are the entity
// domain's. The alternative — a frame split to match the bodies — would author a frame, and
// this tree relays the backend's bytes.
//
// A frame that names no player with a body in this replay is not sent, because it announces
// nobody the client can see.
function placePlayerEntries (frames, held) {
  if (!Array.isArray(held) || held.length === 0) return frames
  const spawned = new Set()
  for (const frame of frames) {
    const key = spawnKey(frame)
    if (key !== null) spawned.add(key)
  }
  const selected = held
    .map(entry => ({ entry, keys: playerUuids(entry?.data) }))
    .filter(candidate => candidate.keys.some(key => spawned.has(key)))
  if (selected.length === 0) return frames
  const needed = new Set(selected.flatMap(candidate => candidate.keys))
  const at = frames.findIndex(frame => needed.has(spawnKey(frame)))
  if (at === -1) return frames
  const entries = selected.map(candidate => candidate.entry)
  return [...frames.slice(0, at), ...entries, ...frames.slice(at)]
}

// The player uuid a spawn frame names, as a comparison key, or null for a frame that is not a
// spawn. A non-player body's uuid is never one the holder holds, so nothing here reads the
// entity type.
function spawnKey (frame) {
  if (!SPAWN_FRAMES.has(frame?.name)) return null
  return playerKey(frame?.data?.objectUUID ?? frame?.data?.uuid)
}

// Move the square's two statements in front of the first chunk frame. The newest of
// each name is kept and every earlier copy is dropped: a body that moved stated the
// square more than once, and a client keeps the last statement it reads.
//
// It reads the stream, so the domain that holds a frame does not matter here: the
// centre lives in `latest` because it is a value the client keeps (#1238), and the
// radius replays from `generic` (#1236).
//
// Nothing moves when no play state is open ahead of the chunks: a play frame written
// before the `login` is one the client reads through the login table, which is the
// connection-killing shape `writeRawTo` refuses elsewhere.
//
// #1040: and the centre it states is the pose's, because a client judges the frames it
// was sent by the last square it was told. The rule and its reason are
// `restateViewCentre`.
//
// #1132: and the radius it states is the ring's, for the same reason from the other side.
// The rule and its reason are `restateViewRadius`.
function declareViewSquare (frames, pose = null, radius = null) {
  const declarations = []
  const rest = []
  for (const frame of frames) {
    const name = frame?.name
    if (name === VIEW_CENTRE_FRAME || name === VIEW_RADIUS_FRAME) declarations.push(frame)
    else rest.push(frame)
  }
  if (declarations.length === 0) return frames
  const firstChunk = rest.findIndex(frame => CHUNK_BEARING.has(frame?.name))
  const login = rest.findIndex(frame => frame?.name === 'login')
  const at = firstChunk === -1 ? rest.length : firstChunk
  if (login === -1 || login > at) return frames
  const newest = name => declarations.filter(frame => frame.name === name).at(-1) ?? null
  const ordered = [
    restateViewCentre(newest(VIEW_CENTRE_FRAME), pose),
    restateViewRadius(newest(VIEW_RADIUS_FRAME), radius)
  ].filter(frame => frame !== null)
  return [...rest.slice(0, at), ...ordered, ...rest.slice(at)]
}

// #1040: the centre the replay states is the chunk the body is in.
//
// The declaration the cache holds is the backend's, and a session outlives the backend
// that stated it: a body moves between servers (#1015), and the lane hands a claim to a
// client that lands on the session it already has, so the newest centre the cache kept
// can describe a world the client is not in. A client that kept that centre answers the
// terrain it is given — which is the terrain around the pose, from the ring the cache
// warmed and from the live stream after it — with "Ignoring chunk since it's not in the
// view range" and stores none of it, and it never leaves "Loading terrain".
//
// So the pose wins over the cached centre, because the centre is only ever a statement
// about where the body stood when it was captured, while the pose is where the client is
// put and where the live stream after the replay delivers terrain.
//
// The frame is restated rather than dropped. A client that was told a radius and no
// centre has no square to judge a chunk by, and the leg's withhold then decides nothing
// (#1040, `bodyFrameWithheld`), which is the conservative answer for a frame nobody can
// place and the wrong one here: this leg can place it. The bytes are the frame's own
// head — the packet id as the version spells it, which is why only the two coordinates
// behind it are rewritten — and `frameHeader` is the reader that agrees with this
// writer on where those two bytes are. A frame this module cannot read is left alone.
function restateViewCentre (frame, pose) {
  if (frame === null || pose === null || typeof pose !== 'object') return frame
  if (!Buffer.isBuffer(frame.buffer)) return frame
  const held = frameHeader(VIEW_CENTRE_FRAME, frame.buffer)
  if (held === null || held.kind !== 'view_centre') return frame
  const chunkX = chunkOfBlock(pose.x)
  const chunkZ = chunkOfBlock(pose.z)
  if (chunkX === null || chunkZ === null) return frame
  // The ordinary attach: the body stands where the backend last said it did, and the
  // replayed bytes are the backend's own.
  if (held.x === chunkX && held.z === chunkZ) return frame
  const id = decodeVarInt(frame.buffer, 0)
  if (id === null) return frame
  // A chunk coordinate is a signed 32-bit value carried as a VarInt, so a negative one
  // is the five-byte two's complement of its unsigned value, which is how a server
  // writes it.
  //
  // The entry is returned as a copy, so the cache keeps the backend's own bytes. That is
  // also the one thing a caller counting the replay by identity has to know: the entry
  // the snapshot holds is not the object the replay carries. `replay-summary` keys its
  // membership by capture sequence for that reason.
  return {
    ...frame,
    // #1040: the decoded fields travel with the bytes. `state-parity.snapshotFrames`
    // builds its expectation from `entry.data`, so a copy whose `data` still named the old
    // square would describe a replay nobody sent the day that domain is compared.
    ...(frame.data !== null && typeof frame.data === 'object'
      ? { data: { ...frame.data, chunkX, chunkZ } }
      : {}),
    buffer: Buffer.concat([
      frame.buffer.subarray(0, id.bytes),
      encodeVarInt(chunkX >>> 0),
      encodeVarInt(chunkZ >>> 0)
    ])
  }
}

// #1132: the radius the replay states is the square the cache's chunk bound was sized for.
//
// The rule is `restateViewCentre`'s, read the other way. A client keeps one square, a
// centre and a radius, and both are statements a backend made. A session outlives the
// backend that stated its square, so both can describe a world the session has left: a
// body moves between servers (#1015), and a lane hands a claim to a client that lands on
// the session it already has. The newest `update_view_distance` the cache kept is an
// ordinary cached frame, so it replays, and it was one backend's statement, frozen at
// capture.
//
// The number that measures the chunks this replay carries is the larger of two: the statement
// the cache replays, and the square the cache's chunk bound was sized for. The replay declares
// the larger of them, and each half of that rule answers a failure in one direction.
//
// A statement smaller than the bound is a backend that advertised less and left — after a
// transfer, or before a reset — and a client that kept it answers terrain the cache still holds,
// and the replay still hands over, with "Ignoring chunk since it's not in the view range": rows it
// needs are dropped, which is a hole no later frame fills. So the bound answers that direction.
//
// A statement larger than the bound is a backend that states a square its own play login never
// named, which `update_view_distance` is free to do: it is not what sizes the bound. Its chunks
// are inside that square, so lowering the statement to the bound would put terrain the replay is
// holding outside the square it declares, which is the same hole from the other side. So the
// statement answers that direction. It is never lowered.
//
// Both are the cache's own numbers, and neither is a ceiling: the configured bound is memory, and
// reading it as a square would lower every statement a backend makes below it.
//
// Both numbers travel on the snapshot: `snapshot().viewRadius` is the cache's bound read as a
// radius, because the bound is the cache's and the replay is built from it. A snapshot that states
// neither (no login named a bound, and the cache holds no `update_view_distance`) leaves the login
// exactly as the backend wrote it, and the square a client keeps is then the login's own.
//
// Restated and never synthesized, on the rule `restateViewCentre` follows: the replay states the
// radius where the cache holds a frame that states one, and adds none to a lane whose backend
// named its square only in the play login. Nothing is lost there, because the login the replay
// carries decides it: a cache is reset before a new backend's login, so that login belongs to the
// backend serving this client, and the square it states is the one the live stream fills. The
// bound can be the larger of the two after such a reset — it is sticky, like the memory it
// describes — but where the cache holds no statement to place beside it, the replay has nothing to
// restate, and the login's own square is the answer. The bytes are the frame's own head, so the
// packet id is the version's, and `frameHeader` is the reader that agrees with this writer on
// where the radius sits. A frame this module cannot read is left alone.
function restateViewRadius (frame, radius) {
  if (frame === null || !Number.isInteger(radius) || radius < 0) return frame
  if (!Buffer.isBuffer(frame.buffer)) return frame
  const held = frameHeader(VIEW_RADIUS_FRAME, frame.buffer)
  if (held === null || held.kind !== 'view_radius') return frame
  // The statement the cache replayed wins where it is the larger one: it is the square the chunks
  // this replay hands over were captured in, so it is never lowered.
  if (held.radius >= radius) return frame
  const id = decodeVarInt(frame.buffer, 0)
  // The frame must be nothing but the id and the radius this writer rebuilds, or the rebuild would
  // drop whatever follows the field. `frameHeader` states where the radius ends for that reason.
  if (id === null || frame.buffer.length !== id.bytes + held.bytes) return frame
  // A radius is a non-negative VarInt, so it is written as it is read. The copy carries the
  // decoded field with the bytes for the reason `restateViewCentre` records: a parity
  // expectation built from `entry.data` must describe the frame the client is sent.
  return {
    ...frame,
    ...(frame.data !== null && typeof frame.data === 'object'
      ? { data: { ...frame.data, viewDistance: radius } }
      : {}),
    buffer: Buffer.concat([frame.buffer.subarray(0, id.bytes), encodeVarInt(radius)])
  }
}

// The `generic` frames that replay with entity state, because their value belongs
// to a body the client already holds. A fixed section order sends every one of
// them after every entity-domain frame, whatever order they were captured in, and
// that is wrong in two ways. A relative move only means something after the
// absolute it followed, so a delta has to replay in the entity state's stream
// instead of at the end of the replay (#35). A body's attributes, equipment, and
// passengers are state the client keeps, so they have to replay inside the
// body's lifetime: an id that died and was reused must not inherit the dead
// body's value (#222).
//
// A frame joins this set only when `client-state.js` decodes it, so the
// equivalence harness and the parity guard can see the order it landed in, and
// only when its value is state rather than a one-shot: `animation`,
// `hurt_animation`, `entity_status`, `damage_event`, and `face_player` keep
// their place because the client plays them and stores nothing. So do
// `move_minecart` and `vehicle_move`, ride interpolation for the vehicle the
// client sits in that no body map holds (the staleness is recorded in
// docs/adr/keep-relative-moves-out-of-the-entity-ring.md), and
// `open_horse_window`, which opens a window and so must replay after the
// `inventories` base it fills.
//
// Everything else keeps its place, because moving it would reorder state that
// does not interact with a body, such as a `close_window` after its
// `window_items`. `remove_entity_effect` is not here: it shares the effect's
// slot with `entity_effect` in the entity domain, so the newest frame about one
// effect is the only one replayed (#222).
export const ENTITY_GENERIC_FRAMES = new Set([
  'rel_entity_move',
  'entity_move_look',
  'entity_look',
  'entity_update_attributes',
  'entity_equipment',
  'set_passengers'
])

// #1204: the body frames this replay withholds when the stream never creates their body. It is one
// list with `ENTITY_REFERENCE_FRAMES` in test/support/client-frame-audit.js, which is the family
// the client's own line names ("Skipping Entity with id"): the audit asks a frame about a body the
// stream never made, and this withholds it. The two are spelled twice because no product module can
// import test/support, and they are the same family.
//
// What is deliberately not here, so the claim above is not wider than the list:
//   - a frame that names a list, `entity_destroy`. A client removes the ids it has and says nothing
//     about the others, so withholding a list would be a rule about a line nobody writes.
//   - the frames a client applies without a line when it holds no body: `entity_effect`,
//     `remove_entity_effect`, `entity_sound_effect`, `hurt_animation`, `entity_status`,
//     `damage_event`, `face_player`, and `entity_update_attributes`, `entity_equipment`,
//     `sync_entity_position` from the rings beside this one. Nothing observed says a client refuses
//     them, so no rule of the audit's names them and this module does not withhold them. #1216 is
//     the ticket that would take that class, one observation at a time.
const ENTITY_SUBJECT_FRAMES = new Set([
  'animation',
  'attach_entity',
  'entity_head_rotation',
  'entity_look',
  'entity_metadata',
  'entity_move_look',
  'entity_teleport',
  'entity_velocity',
  'rel_entity_move',
  'set_passengers'
])

// The login frame, whose entity is the one body a client has before any spawn arrives.
const LOGIN_FRAME = 'login'

// Cache entries in replay order.
//
// Every section replays where the header documents it, except that the frames in
// `ENTITY_GENERIC_FRAMES` replay merged with `entities` by capture sequence. The
// cache routes an entity's absolute position frames to one domain and its deltas
// to another, so a section-ordered replay applies the deltas after the correction
// that ended them and lands the entity somewhere the backend never put it; the
// same split sends a body's attributes, equipment, and passengers past the
// removal that ended the body. Entries carry the sequence, so the merge needs no
// new field. The cache rebuilds its keyed entity domain in capture order before
// it reaches this function, so the two lists are both in `seq` order and the
// merge compares like with like.
//
// A chunk batch start that no later finish is left to close is withheld, and
// `withholdUnclosedBatchStarts` says why (#1096). The rule lives here rather than
// in `synthAttach` because this is also the parity expectation: two orders would
// drift, and the parity check would then compare against a replay nobody sends.
//
// `pose` is the position this replay is built around, which `synthAttach` injects as
// its one synthesized frame and which `declareViewSquare` restates the centre for
// (#1040). A caller that holds no pose of its own reads `snapshot.pose`, which is how the
// parity expectation gets the same square the stream was given: the cut the core
// publishes carries the snapshot and the pose as two fields, and the rungs spread the pose
// onto the snapshot they hand `state-parity`.
export function replayFrames (snapshot, { includeConfig = true, pose = undefined, withheld = null } = {}) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('snapshot is required')
  if (typeof includeConfig !== 'boolean') throw new TypeError('includeConfig must be a boolean')
  if (withheld !== null && !Array.isArray(withheld)) throw new TypeError('withheld must be an array when it is given')

  const squarePose = pose === undefined ? (snapshot.pose ?? null) : pose

  const entityFrames = snapshot.entities ?? []
  const generic = snapshot.generic ?? []
  const entityState = generic.filter(frame => ENTITY_GENERIC_FRAMES.has(frame?.name))
  const restOfGeneric = generic.filter(frame => !ENTITY_GENERIC_FRAMES.has(frame?.name))

  const frames = []
  for (const section of REPLAY_SECTIONS) {
    if (section === 'config') {
      if (includeConfig) frames.push(...(snapshot.config ?? []))
      continue
    }
    if (section === 'entities') {
      frames.push(...mergeByCapture(entityFrames, entityState))
      continue
    }
    if (section === 'generic') {
      frames.push(...restOfGeneric)
      continue
    }
    frames.push(...(snapshot[section] ?? []))
  }
  return placePlayerEntries(
    declareViewSquare(
      withholdUnclosedBatchStarts(withholdUnspawnedBodies(frames, withheld)),
      squarePose,
      snapshot.viewRadius ?? null
    ),
    snapshot[PLAYER_ENTRY_SECTION] ?? []
  )
}

// #1204: every frame about a body this stream never creates is withheld.
//
// The entity ring is bounded (#213), so a session that lived long enough holds a
// `entity_metadata` for a body whose spawn it no longer has, and a backend can state one for a
// body this client was never shown. A vanilla client answers either with "Skipping Entity with
// id" in its own log and drops the frame: nothing is drawn, nothing is stored, and the frame is
// a line. The batch rule above withholds a frame the client cannot use for the same reason, and
// this is that rule for a body.
//
// The bodies a stream creates are the login's own — the client has it before any spawn — and
// every spawn the stream carries, read in the stream's order, so a frame that arrives before
// its body's spawn is withheld and one after it is kept. A frame whose id cannot be read is
// kept: a frame nobody can attribute is not evidence of a missing body.
// `withheld` is the caller's array, when it has one: `replay-summary` counts the frames this
// pass takes, and a reader of that count should not have to infer it from the absence of a frame
// in a second module's output.
function withholdUnspawnedBodies (frames, withheld = null) {
  const created = new Set()
  const kept = []
  for (const frame of frames) {
    const name = frame?.name
    const id = entityIdOf(frame?.data)
    if (name === LOGIN_FRAME || SPAWN_FRAMES.has(name)) {
      if (id !== null) created.add(id)
      kept.push(frame)
      continue
    }
    if (ENTITY_SUBJECT_FRAMES.has(name) && id !== null && !created.has(id)) {
      if (withheld !== null) withheld.push(frame)
      continue
    }
    kept.push(frame)
  }
  return kept
}

// An entity id as a comparison key, because a fixture that writes 55 and a decode that writes
// '55' are one body and not two. Exported for replay-summary, which counts the frames this
// withhold takes and must agree with it about which body a frame names.
export function entityIdOf (data) {
  const id = data?.entityId
  return id === undefined || id === null ? null : String(id)
}

// Two lists, each already in capture order, merged into one. A frame without a
// sequence sorts last, so a hand-built snapshot stays deterministic and keeps
// its documented order.
function mergeByCapture (entityFrames, entityState) {
  const merged = []
  let e = 0
  let g = 0
  while (e < entityFrames.length || g < entityState.length) {
    const nextEntity = entityFrames[e]
    const nextState = entityState[g]
    if (nextState === undefined || (nextEntity !== undefined && captureSeq(nextEntity) <= captureSeq(nextState))) {
      merged.push(nextEntity)
      e++
    } else {
      merged.push(nextState)
      g++
    }
  }
  return merged
}

function captureSeq (frame) {
  return Number.isFinite(frame?.seq) ? frame.seq : Number.POSITIVE_INFINITY
}

export function synthAttach ({
  snapshot,
  pose,
  teleportId = 0,
  positionName = 'position',
  includeConfig = true
} = {}) {
  if (!snapshot) throw new TypeError('snapshot is required')
  if (!pose || typeof pose !== 'object') throw new TypeError('pose is required')
  if (typeof includeConfig !== 'boolean') throw new TypeError('includeConfig must be a boolean')

  const frames = []
  const counts = { replayed: 0, skipped: 0, synthesized: 0 }
  let nextTeleportId = teleportId
  let positionInjected = false
  let sawBatchStart = false

  function injectPositionIfNeeded () {
    if (positionInjected) return
    positionInjected = true
    counts.synthesized++
    frames.push({
      synth: 'position',
      name: positionName,
      packet: {
        teleportId: ++nextTeleportId,
        x: pose.x,
        y: pose.y,
        z: pose.z,
        yaw: pose.yaw ?? 0,
        pitch: pose.pitch ?? 0,
        ...POSITION_PACKET_DEFAULTS
      }
    })
  }

  // #1030: the one frame the policy marks not replayable and a replay still carries. The
  // exemption is the section and not the name, so a `player_info` frame a cached domain
  // holds is still dropped (#1027): the holder outside the cache is the only thing that says
  // a client needs one, and it says it by putting the frame on its own section. Membership is
  // by identity, so the section has to carry the holder's own entries and not copies of them.
  const heldPlayers = new Set(
    Array.isArray(snapshot[PLAYER_ENTRY_SECTION]) ? snapshot[PLAYER_ENTRY_SECTION] : []
  )

  // When omitConfiguration is set the configuration replay prefix is left
  // out entirely: the live front leg already replays the cached configuration
  // frames during its own configuration phase, so the play-state attach must
  // not replay them a second time. Default keeps B1 fake-test behavior.
  for (const frame of replayFrames(snapshot, { includeConfig, pose })) {
    if (LEG_OWNED.has(frame.name) && !heldPlayers.has(frame)) {
      counts.skipped++ // belt-and-suspenders: the cache should have dropped it
      continue
    }
    if (!positionInjected && (frame.name === BATCH_START_FRAME || frame.name === 'map_chunk')) {
      injectPositionIfNeeded()
      sawBatchStart = sawBatchStart || frame.name === BATCH_START_FRAME
    }
    frames.push({ name: frame.name, buffer: frame.buffer })
    counts.replayed++
  }

  if (!positionInjected) {
    // No chunk-bearing frame in the snapshot: still land the client on the
    // current pose, at the end of the replay.
    injectPositionIfNeeded()
  }

  return { frames, teleportId: nextTeleportId, counts, sawBatchStart }
}

// Live (attached) handling of a backend position frame: the attaching client
// gets a renewed position packet with the proxy's own teleportId, and the
// session pose follows the backend's teleport.
export function synthBackendPosition ({ backendPacket, pose, teleportId }) {
  return {
    pose: {
      x: backendPacket.x,
      y: backendPacket.y,
      z: backendPacket.z,
      yaw: backendPacket.yaw,
      pitch: backendPacket.pitch
    },
    frame: {
      synth: 'position',
      name: 'position',
      packet: {
        teleportId: teleportId + 1, // caller's monotonic counter
        x: backendPacket.x,
        y: backendPacket.y,
        z: backendPacket.z,
        yaw: backendPacket.yaw,
        pitch: backendPacket.pitch,
        ...POSITION_PACKET_DEFAULTS
      }
    }
  }
}
