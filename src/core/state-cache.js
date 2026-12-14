// B1 monoplayer core: pure, bounded state cache.
//
// Product-shaped replacement for the protocol spike's raw frame ring
// (src/spike/proxy.js cacheFrame). The cache partitions every clientbound frame
// into bounded domains so a reattach can be rebuilt from state, not from an
// unbounded stream replay.
//
// Domains:
//   prefix    - ordered join prefix captured before warm; replayed verbatim
//   config    - ordered configuration-phase replay prefix (per-leg frames off)
//   chunk     - latest map_chunk per chunk key; unload_chunk removes the key
//   block     - FIFO ring of block-mutation frames
//   entity    - keyed by entity and slot: the newest frame per entity, per
//               metadata index; raw frames, replayed as captured
//   inventory - latest window frame per windowId
//   latest    - latest volatile state frame (update_health, abilities, the view
//               centre, ...) per name, and per selector where one name carries
//               several frames (#1213); a reason the client plays keeps no slot
//               at all (#1218)
//   generic   - FIFO ring for everything else state-bearing. GENERIC_FRAMES and
//               GENERIC_CANDIDATES declare every flat frame the #1233 rule files here,
//               with the reason the ring is right or the ticket that gives it a slot
//
// Whether a frame is cacheable comes from clientbound-policy.js. Per-leg
// frames, live-only chat, and blocked connection-control frames never enter
// the cache and therefore cannot be replayed onto a later attach.
//
// Purity: no I/O, no timers, no sockets. `buffer` is opaque. `data` (the decoded
// fields used for keys) is optional for the chunk, block, inventory, and latest
// domains, and required for the entity domain: without it every entity frame
// collapses into one id-less record, because the id and the metadata index are
// decoded fields and not buffer offsets. The caller owns both.

import { clientboundPolicy } from './clientbound-policy.js'
import { viewDistanceForBound } from './client-settings.js'

const CHUNK_OP = { domain: 'chunk', op: 'set' }
const UNLOAD_OP = { domain: 'chunk', op: 'remove' }

const BLOCK_FRAMES = new Set([
  'block_update',
  'block_change',
  'block_action',
  'multi_block_change',
  'block_break_animation'
])

// Entity state is keyed by entity, not by arrival order (#213): see the
// `entities` map below for the slot rule and the reason. An absolute position
// belongs here rather than in `generic`, so a correction and the delta it ended
// are in different domains (issue #23).
//
// Only names the clientbound policy accepts appear here: the policy answers
// `block` for an unknown name, and `classifyPlay` drops it before this set is
// consulted. `entity_position` is the pre-rename spelling the older fakes
// still send.
//
// The frames join-synth merges out of `generic` are deliberately absent, and
// join-synth's `ENTITY_GENERIC_FRAMES` is the one list of them. They stay in
// `generic`, and join-synth replays the two domains merged in capture order, so
// a frame still lands where it was captured. Two groups need that. A per-tick
// position delta is additive, and a slot holds the newest frame for its key, so
// routing one here would replay the last delta and none of the ones it built on
// (issue #35). A body's attributes, equipment, and passengers replace a value
// the client keeps, so a fixed section order applies the newer frame before the
// older one it superseded (issue #222).
//
// `remove_entity_effect` is the exception: it belongs here, under the effect's
// own slot, because it is the newest word about an effect rather than a step in
// a stream. Splitting the pair would put the add in a slot that outlives the
// generic ring and the removal in the ring itself, and the bound would then
// replay an effect the backend removed (issue #222).
const ENTITY_FRAMES = new Set([
  'sync_entity_position',
  'entity_destroy',
  'remove_entity_effect',
  'entity_teleport',
  'entity_metadata',
  'spawn_entity',
  'entity_head_rotation',
  'entity_velocity',
  'entity_effect',
  'remove_entities',
  'add_entity',
  'attach_entity',
  'entity_sound_effect',
  'entity_position'
])

const INVENTORY_FRAMES = new Set(['window_items', 'set_slot'])

// #1213: volatile frame-to-frame state where only the newest value matters, and
// what identifies one value. Frame name alone is not that: it is enough only for
// a name whose every frame is one value for the player.
//
// A name is declared on exactly one of the two sides below, and a name on neither
// is not in the domain. The audit in test/core/state-cache.test.js reads both
// tables, so a name added to one without a row fails, and so does a row whose
// name the policy files somewhere other than here.
//
// One slot per name, then, for these: each frame replaces the value the previous
// one left, so the last one is the whole state and the ones before it are dead
// weight. The reason beside each name is why that is true for that name.
export const LATEST_ONE_PER_PLAYER = new Map([
  // #1217: 26.x states the health, food and saturation triple in `update_health`,
  // and before this row the frame sat in the generic FIFO ring, where any traffic
  // evicted it. That is #1213's defect one name over. `health` is not here: it is
  // the fixture spelling, and a slot only a fixture fills is the phantom slot
  // #1213 removed for `food` and `entity_event`. The policy still admits it as a
  // legacy spelling, so a fixture's frame lands in `generic`.
  ['update_health', { reason: 'one health, food and saturation triple for the player the client is, and the newest frame replaces all three' }],
  // #1238: the centre of the square a client keeps. Before this row it sat in the generic
  // ring, where any traffic evicted it, and a replay of a quiet body then stated no centre
  // at all. docs/product-core.md states the rule and its consequence beside the withhold.
  ['update_view_position', { reason: 'one chunk centre for the player the client is, and the newest frame replaces it: the front leg judges every withheld chunk by this square (#1040), and a replay needs the frame itself to state a centre' }],
  ['experience', { reason: 'one progress and level pair for the player: a later frame states the whole pair, not a step in it' }],
  ['abilities', { reason: 'one flags and two speeds for the player: the frame carries all three, so a later one supersedes the earlier' }],
  ['held_item_slot', { reason: 'one selected hotbar slot for the player, which the newest frame names' }],
  ['advancements', { reason: 'a full-state replace frame: a later one resets, adds and progresses the whole map, so a raw replay would hand a client the older map and lose the newer one' }]
])

// A name that carries unrelated frames under one name needs a selector, and the
// selector is the field that tells them apart. `game_state_change` is fourteen
// of them: a rain level, a chunk wait, the respawn screen, and the game mode
// itself, and its reason byte says which one a frame is.
//
// One slot per name was the defect (#1213). The newest of any of those fourteen
// evicted the mode the backend stated, so a claiming client landed in whatever
// mode its client defaults to, and a region change or a respawn fixed it by
// making the backend say the mode again. That is what the owner reported.
//
// The slot is one value per (name, selector): a second statement of the same
// reason replaces the first, and a different reason keeps its own slot.
//
// `select` is the field this name is keyed by, and it is one field name rather
// than a list because no frame needs two. A row's other key is `reason`, the
// argument, as in every declaration table here. KEYED_OPERATION_FRAMES spells its
// field `operation` because there the field carries an operation code; this one
// says which of a name's unrelated frames a frame is. The frame that would need
// two, an entity and its event, is `entity_status` in 26.x, and it is a one-shot
// the client plays and does not store, so no state domain keys it at all.
export const LATEST_SELECTORS = new Map([
  ['game_state_change', {
    select: 'reason',
    reason: 'a mapper of fourteen values, and only change_game_mode states the game mode. The float beside it carries the mode ordinal for that reason, a rain or thunder level for the two level reasons, a flag for limited_crafting, and nothing the client reads for the rest. So the reason identifies the state and the float does not: keying on the float would split one state into as many slots as a backend sends frames. This row says how a reason the client keeps is keyed. Which of them it keeps is GAME_STATE_REASONS below (#1218)'
  }]
])

// #1218: the two answers a `game_state_change` reason can have. The words are the
// ticket's, so a reader who knows the ticket knows the row.
export const GAME_STATE_DISPOSITION = Object.freeze({ KEPT: 'kept', PLAYED: 'played' })

// #1218: `game_state_change` is one name whose reasons split in two. #1213 keyed the
// name by its reason, which is right for a reason that states a value and wrong for one
// that is an event: a slot holds the frame, and a later attach is handed an event that
// already happened. A replayed `win_game` is the "You won!" screen, and its button sends
// a respawn as the puppet. A replayed `demo_event` is the demo prompt.
//
// A row is `kept` when the frame writes a value the client holds, so a later frame of
// the same reason restates it and the newest one is the whole state. It is `played` when
// the frame does something and stores nothing, so a replay would do it again.
//
// The evidence is vanilla's own `ClientPacketListener.handleGameEvent`, one `if` chain
// over exactly the reasons below, and the rows name the call each reason makes:
// the two raining setters, `setRainLevel`, `setThunderLevel`, `setLocalMode`,
// `setShowDeathScreen`, `setDoLimitedCrafting`, and the played side's `WinScreen`,
// `DemoIntroScreen`, `playSound`, `addParticle`, `displayClientMessage` and
// `LevelLoadTracker.loadingPacketsReceived`.
//
// The rule binds the warm domains and not the join prefix. Before warm every cacheable
// frame joins the verbatim prefix, which #1213 never keyed, so a played reason that
// arrives during a join still replays. #1229 owns that hole.
//
// Fail closed, twice over. A reason this table does not name keeps no slot, and neither
// does a frame the leg handed no reason at all: a frame nobody can name is a frame this
// cache does not understand, and a replay states only what it understands. So a protocol
// bump cannot start replaying a reason nobody has read, and the audit in
// test/core/state-cache.test.js fails until that reason has a row.
//
// `byte` is the mapper's own value, because a caller may hand the byte rather than the
// name a leg decodes: `src/core/spectator-mode.js` states `change_game_mode` as 3, and a
// fixture may do the same. Two spellings of one reason are one row.
export const GAME_STATE_REASONS = new Map([
  ['no_respawn_block_available', {
    byte: 0,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: 'one chat line, `player.displayClientMessage(translatable("block.minecraft.spawn.not_valid"))`, and nothing kept: a later attach would read a spawn failure it never had. The issue reads this row as setting the respawn screen, and the handler sets no screen'
  }],
  ['start_raining', {
    byte: 1,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`levelData.setRaining(true)` and `level.setRainLevel(0)`: two values a later frame states again, and the weather a client lands in'
  }],
  ['stop_raining', {
    byte: 2,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`levelData.setRaining(false)` and `level.setRainLevel(1)`: the pair start_raining names, set the other way'
  }],
  ['change_game_mode', {
    byte: 3,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`gameMode.setLocalMode(GameType.byId(i))`, the mode the client reads for its own controls. #1213 is this row: a chunk wait evicted it and a claiming client landed in its default'
  }],
  ['win_game', {
    byte: 4,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`setScreen(new WinScreen(true, ...))`, a screen whose button sends `PERFORM_RESPAWN` as the puppet: a later attach would be told it won, and could then respawn a body it is not playing'
  }],
  ['demo_event', {
    byte: 5,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`param 0` opens `DemoIntroScreen` and 101 to 104 add a demo hint to chat and narrate it: the prompt a client attaches into, and a lie about a session that is not a demo'
  }],
  ['play_arrow_hit_sound', {
    byte: 6,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`level.playSound(player, ..., ARROW_HIT_PLAYER)`: a sound at the player, and nothing kept'
  }],
  ['rain_level_change', {
    byte: 7,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`level.setRainLevel(f)`: one float a later frame replaces'
  }],
  ['thunder_level_change', {
    byte: 8,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`level.setThunderLevel(f)`: the shape rain_level_change has, for thunder'
  }],
  ['puffer_fish_sting', {
    byte: 9,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`level.playSound(player, ..., PUFFER_FISH_STING)`: the sting the ticket names'
  }],
  ['guardian_elder_effect', {
    byte: 10,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`level.addParticle(ELDER_GUARDIAN, ...)`, and a curse sound when the param is 1: a burst, not a value'
  }],
  ['immediate_respawn', {
    byte: 11,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`player.setShowDeathScreen(f == 0)`: one boolean on the player, and the newest statement of it wins. So a replay may state it, and the second "arguably" row of the issue is state'
  }],
  ['limited_crafting', {
    byte: 12,
    disposition: GAME_STATE_DISPOSITION.KEPT,
    reason: '`player.setDoLimitedCrafting(f == 1)`: one boolean, restated by a later frame'
  }],
  ['level_chunks_load_start', {
    byte: 13,
    disposition: GAME_STATE_DISPOSITION.PLAYED,
    reason: '`levelLoadTracker.loadingPacketsReceived()`, a transition on `LevelLoadTracker.ClientState` and not a value: the call is ignored unless the tracker waits for the server, which only `startClientLoad` (login, respawn) enters. A transition is not something a client keeps one of'
  }]
])

// The rows by their mapper byte, derived so the two spellings cannot disagree.
const GAME_STATE_REASONS_BY_BYTE = new Map([...GAME_STATE_REASONS].map(([name, row]) => [row.byte, name]))

// Whether one reason states a value the client keeps, which is the only shape this
// domain holds a slot for. Everything else answers false: a reason the table does not
// name, a byte that names none, a missing field, a value that is neither. That false is
// the fail-closed default the table's own note gives the reason for.
export function gameStateReasonKept (reason) {
  let name
  if (typeof reason === 'string') {
    // The spelling a leg hands: the mapper decoded to its name.
    if (GAME_STATE_REASONS.has(reason)) return GAME_STATE_REASONS.get(reason).disposition === GAME_STATE_DISPOSITION.KEPT
    // A mapper spelled as its byte, as a fixture and the core's own spectator frame may
    // hand one. One reason is one row under either spelling.
    if (!/^\d+$/.test(reason)) return false
    name = GAME_STATE_REASONS_BY_BYTE.get(Number(reason))
  } else if (Number.isInteger(reason)) {
    name = GAME_STATE_REASONS_BY_BYTE.get(reason)
  } else {
    return false
  }
  return name !== undefined && GAME_STATE_REASONS.get(name).disposition === GAME_STATE_DISPOSITION.KEPT
}

// The name whose selector values are reasons that split this way, and the name the
// guard in `push` reads. The audit in test/core/state-cache.test.js holds it to
// LATEST_SELECTORS, so the guard cannot go quiet because the selector row moved.
export const REASON_KEYED_FRAME = 'game_state_change'

// The names the domain holds, derived from the two declarations so no third list
// can drift from them.
//
// KEYED_OPERATION_FRAMES below is the other family a name may not join: an
// operation on a record the client keeps is not a value a later frame replaces,
// and the audit refuses one here.
//
// Two names left this set in #1213, and neither is a behaviour change: `food`
// and `entity_event`. No version this tree speaks carries either (26.x states
// health, food and saturation together in `update_health`, and the frame
// `entity_event` stood for is `entity_status`, a one-shot the client plays and
// does not store), and clientbound-policy.js answers neither, so `classifyPlay`
// filed both in `drop` before this domain was consulted. Each was a slot nothing
// could fill, so the claim beside it was one no case could hold. `health` left in
// #1217 for the same reason; the row at `update_health` says which name is live.
export const LATEST_FRAMES = new Set([
  ...LATEST_ONE_PER_PLAYER.keys(),
  ...LATEST_SELECTORS.keys()
])

// The fields a frame uses to select between adding a record and updating one,
// spelled as the vendored 26.2 protocol table spells them. A frame carrying one
// is either an operation on a record the client keeps, or one whole value it
// replaces, and the two are not distinguishable from the field itself. So every
// such name is declared below with which of the two it is, and the audit test
// finds the family with this set.
export const OPERATION_SELECTORS = new Set(['action', 'mode', 'operation'])

// #1027: frames whose family is an operation on a record the client keeps per
// id, and how the cache treats each one.
//
// A recency bound is right only where a later frame supersedes the earlier one.
// One slot per name in `latest`, one per selector where a name carries several,
// and one FIFO in `generic` are bounds of that shape. A frame that names an id
// and carries an operation is not. An `UPDATE` whose `ADD` the bound evicted is
// a disconnect for one family and a silently skipped body for the other. So the disposition is declared per name rather
// than left to whichever domain the classifier happens to reach.
//
//   live-only              never cached, never replayed, still relayed live, so
//                          the policy's own word for it. The frame is a nicety
//                          the client can live without, and a record per id is
//                          not worth a session.
//   blocked                never crosses at all. The same family, and the frame
//                          is one a client crashes on rather than ignores, so a
//                          live UPDATE is as fatal as a replayed one.
//   replayed-from-recency  replayed from the generic ring today. Either a later
//                          frame really does supersede the whole value, or the
//                          family is a defect this ticket did not take, and the
//                          reason names that ticket.
//
// The property the three dispositions serve (#1028): a replay carries no
// operation whose record it does not also carry. A row is one of the two ways
// to keep it — the family never replays, or a later frame really does supersede
// the whole value — and the third, a domain keyed like the family so the replay
// can carry both the add and the newest operation, is #1030's.
//
// The property holds for the families this map declares, and a frame that names
// another family's record without carrying a selector is outside it by
// construction: the audit cannot see such a frame, so it cannot hold it. That
// blind spot and the guard that closes it are #1111.
//
// A name the vendored table gives a selector to, and that is not declared here,
// fails the audit. So does a declared name the table no longer carries.
export const KEYED_OPERATION_FRAMES = new Map([
  ['player_info', {
    operation: 'action',
    disposition: 'live-only',
    reason: 'keyed by player uuid, with ADD_PLAYER and seven UPDATE_* actions. A bounded window replays a later UPDATE whose ADD it dropped, which a client ignores before skipping the entity that follows, and one frame lists several players, so a domain here would have to split frames to replay one. The ADD a body needs is held outside the cache and replayed in front of it (#1030, src/core/pending-player-info.js); the entry that names the puppet is still the frame the proxy writes per attach (#614, #618)'
  }],
  ['tracked_waypoint', {
    operation: 'operation',
    disposition: 'blocked',
    reason: 'keyed by waypoint uuid or name, with TRACK, UNTRACK and UPDATE. An UPDATE with no TRACK behind it is a null map read and a disconnect, ClientWaypointManager.updateWaypoint, and every client of this leg joins a session already running, so a live UPDATE is as fatal as a replayed one. Blocked until the front leg can withhold it from a spectator alone (#1014). A locator bar is a nicety, a crash is not'
  }],
  ['boss_bar', {
    operation: 'action',
    disposition: 'blocked',
    reason: 'add, remove and four update actions keyed by bar uuid, and the overlay dereferences the bar for every update it does not resolve first (BossHealthOverlay.updateName is events.get(uuid).setName(...), no null check), so an update with no add behind it is a NullPointerException on the render thread and a disconnect. A client attaches after the puppet joined, so a live update is as fatal as a replayed one, and blocked is the only disposition that keeps both off the wire: a session has no boss bar'
  }],
  ['teams', {
    operation: 'mode',
    disposition: 'live-only',
    reason: 'add, remove, change, join and leave keyed by team name. The client tolerates the half pair: an update for a team it does not have logs "Received packet for unknown team" and returns before it dereferences, so the live frame crosses and the replay does not, which costs a spectator the teams created before it attached, and their nametags and colours with them'
  }],
  ['scoreboard_objective', {
    operation: 'action',
    disposition: 'live-only',
    reason: 'add, remove and change keyed by objective name. The client tolerates the half pair the same way: an update for an objective it does not have is a silent no-op, because the handler resolves it and wraps its work in a null check with no else, so the live frame crosses and the replay does not, which costs a spectator the objectives created before it attached, and the sidebar with them'
  }],
  ['tile_entity_data', {
    operation: 'action',
    disposition: 'replayed-from-recency',
    reason: 'one action value, a set for one block position, and a later frame for the position supersedes it: nothing the client keeps is left behind'
  }],
  ['chat_suggestions', {
    operation: 'action',
    disposition: 'replayed-from-recency',
    reason: 'add, remove and set over the client\'s suggestion list, which is one value rather than a record per id: a set replaces it and a later frame wins'
  }]
])

// #1231: every field of the cache's metrics literal below has a decision, and these
// declarations are that decision. The heartbeat's `bodies[]` row is built field by field
// (src/service/start-live.js), so a counter crosses to an operator only if it is named
// in CACHE_FIELDS: that list is the one home of the published set, and both readers of
// the literal copy through it. The ladder's `cacheStats` line (src/service/readiness.js)
// is the second reader, so the pod log and the heartbeat cannot name different fields.
//
// The fields in CACHE_FIELDS are the ones docs/telemetry.md states as `bodies[]` rows,
// and they answer the questions an operator asks about a body: did its cache keep the
// frames, and how many did it discard. #216 counts the same pair process-wide, on the
// service's own literal (src/service/monoplayer.js), which is why a body's row is where
// the per-body reading lives. Nothing else in the literal is a per-body fact an operator
// acts on, and CACHE_INTERNAL says so one field at a time.
//
// The pair is a decision rather than a dump. A counter added to the literal fails
// test/observability/cache-fields-doc.test.js until it is either in CACHE_FIELDS, with
// the `bodies[]` row that publishes it, or in CACHE_INTERNAL with the reason an
// operator never reads it. #1218's `playedReasons` is the counter that had neither: it
// was written, read by its own cases, and removed once somebody noticed.
export const CACHE_FIELDS = Object.freeze(['framesCached', 'framesDropped'])

// The rest of the literal, each with why no `bodies[]` row states it. Every one is a
// diagnostic: the cache's own cases read it, or the ladder does, and none of them is a
// number an operator acts on per body.
export const CACHE_INTERNAL = new Map([
  ['overflows', 'the bound each domain overflowed. The ladder reads three of its keys (`overflows.entity`, `.entityDepth` and `.entityFrames`) as O51 evidence (src/ladder/loopback.js, the entity-domain check). A `bodies[]` row has no shape for a map, and the bound it measures is the deployment\'s configuration rather than the body\'s state'],
  ['evictions', 'how many slots a bound dropped, per domain (`inventory`, `latest`). The cache\'s cases read it, and an operator sees the effect as a smaller `frames` or a replay that states less. A row would need the same per-domain map neither table has a shape for'],
  ['entityFlushes', 'how many world changes emptied the entity domain (`flushEntities`). The cache\'s cases read it. A body\'s row already reports how many entities it holds now'],
  ['entitySuppressed', 'frames the entity domain ignored because its bound had already dropped the body behind them (#213, #218). The cache\'s cases read it, and a row would report the cost of a bound next to the terrain-sized `chunkBytes` that is the operator\'s memory question'],
  ['warmComplete', 'the cache\'s own count of warm completions. The `warmComplete` log line is the session\'s (src/core/session.js), a different fact, and a body\'s `warm` flag already says whether its cache is warm'],
  ['warmFallback', 'how many times `forceWarm` declared the prefix settled at its edge instead of waiting for `chunk_batch_finished`. The cache\'s cases read it. The lane\'s `warmFallback` log line is the service\'s, a different fact'],
  ['restores', 'how many snapshots this cache restored, which is a claim and transfer count the cache\'s cases read. The ladder\'s `restores` evidence is the session\'s reconfiguration count (src/ladder/loopback.js), not this one']
])

// #1233: `classifyPlay` files a cacheable frame in `generic` unless a declaration names
// it, and nothing noticed a frame whose every message states one value per player landing
// there. #1213 and #1217 each found one by hand, one name apart (`game_state_change`'s
// reason, then `update_health`), and a defect found twice by hand is a guard missing.
//
// The rule, as the case in test/core/state-cache.test.js computes it: a frame the
// clientbound policy caches, that `classifyPlay` files in `generic`, whose own field list
// carries no `UUID`, no field named in OPERATION_SELECTORS, and no inline container,
// at any depth through an array, an option, a switch or a top-bit-set-terminated array.
// A field's named type is not resolved: `SpawnInfo` and `Slot` count as values, which is
// why `respawn` is flagged. So the rule is a candidate detector and not a verdict. It
// flags events, transitions and markers beside the state it is looking for.
//
// A map each, because the answers differ. The declarations sit beside `classifyPlay` rather
// than in a case, the way KEYED_OPERATION_FRAMES does, so the person who files a name here
// reads the rule that will ask about it.
//
//   GENERIC_FRAMES      the ring is the right home, and the reason says why: an event, a
//                       marker, a per-tick delta, an opaque payload, or a frame a replay
//                       may state again without doing anything twice.
//   GENERIC_CANDIDATES  the frame states one value per player, or one per key, so the
//                       ring can evict state a replay needs. The row carries the ticket
//                       that decides its slot (#1236). A frame leaves this map when its
//                       domain lands, and the case fails until the row goes with it.
//
// What the rule misses, which is the acceptance's last line: `update_time`. Each entry of
// `clockUpdates` states one clock for a player (its `totalTicks`, `partialTick` and
// `rate`), which is one value per player, and the frame escapes only because that entry is
// a container inside an array. #1236 owns it. The case holds the miss, so this note cannot
// claim more than the scan checks.
//
// Two cacheable frames carry no payload the 26.2 table spells (`custom_report_details`,
// `server_links`), so the rule reads no field for them and cannot acquit them by shape.
// Their rows say so rather than invent a shape.
export const GENERIC_FRAMES = new Map([
  ['acknowledge_player_digging', {
    reason: 'the ack for one serverbound dig request, keyed by the sequence id the client sent. Nothing is kept: the client reads it as leave to keep digging, and a replay would answer a request this session never made'
  }],
  ['action_bar', {
    reason: 'the action bar line, which the client fades on its own clock. A replay would print a line the session moved past, and a client that attaches late shows none, which is what it sees anyway'
  }],
  ['animation', {
    reason: 'one swing or damage beat for one entity. The client plays it, and the entity domain holds the newest state per slot rather than a beat to play again'
  }],
  ['chunk_batch_finished', {
    reason: 'the warm marker itself (`WARM_MARKER`). The cache turns warm on it and join-synth withholds a batch start it cannot close (#1096), so it is a marker the replay reads rather than a value a slot replaces'
  }],
  ['chunk_batch_start', {
    reason: 'a marker with no fields. `withholdUnclosedBatchStarts` (src/core/join-synth.js) is what reads it, and a finish that follows a withheld start is harmless (#1096)'
  }],
  ['clear_titles', {
    reason: 'clears the title, subtitle and their timings on the client\'s screen. A replay would clear a title the session finished minutes ago'
  }],
  ['collect', {
    reason: 'one item pickup between two entity ids: an event, and a replay would play the pickup again'
  }],
  ['craft_recipe_response', {
    reason: 'the answer to a recipe request the client made, carrying the display it asked for. Nothing is stored: the ghost-recipe list is the client\'s, and this frame states the entry when it arrives'
  }],
  ['custom_payload', {
    reason: 'opaque bytes under a channel name. This cache cannot read them, so it cannot key a slot by what they say, and the client\'s own handler decides what they mean'
  }],
  ['custom_report_details', {
    reason: 'the 26.2 table maps this name and spells no payload for it, so the rule reads no field and cannot acquit it by shape. What it states is the server\'s chat-report detail, which the client reads once'
  }],
  ['damage_event', {
    reason: 'one hit\'s cause ids and a knockback position: a beat, and the health it leads to arrives as `update_health`, which the latest domain holds'
  }],
  ['debug_block_value', {
    reason: 'a debug subscription update for one block position: a dev-tool value the F3 overlay redraws'
  }],
  ['debug_chunk_value', {
    reason: 'a debug subscription update for one chunk: the same overlay, keyed by a chunk position no domain here holds'
  }],
  ['debug_entity_value', {
    reason: 'a debug subscription update for one entity: a reading the overlay draws, and the entity domain holds state rather than a debug value'
  }],
  ['debug_event', {
    reason: 'one debug subscription event: a single reading the overlay shows'
  }],
  ['debug_sample', {
    reason: 'a sample array and its type: a dev-tool reading, and the array is the frame\'s own measurement rather than state a later frame replaces'
  }],
  ['death_combat_event', {
    reason: 'a death message naming a player id: a line to print'
  }],
  ['declare_commands', {
    reason: 'the command tree, sent whole at a join: one list the client rebuilds from, not a value a later frame replaces. Its array holds the tree\'s own records'
  }],
  ['end_combat_event', {
    reason: 'the combat timer ran out: a transition'
  }],
  ['enter_combat_event', {
    reason: 'entering combat: a transition with no fields'
  }],
  ['entity_look', {
    reason: 'one entity\'s look delta for a tick. A per-tick delta is additive, so an entity slot would replay the last one and none it built on (#35)'
  }],
  ['entity_move_look', {
    reason: 'one entity\'s position and look delta for a tick: the same additive step, and the same #35 reason'
  }],
  ['entity_status', {
    reason: 'a status byte for one entity (death, taming, a totem): the client plays it, and one is not a value a later frame replaces'
  }],
  ['explosion', {
    reason: 'an explosion at a position with its particles and sound: a burst, and the terrain it changed arrives as block frames'
  }],
  ['face_player', {
    reason: 'a camera hint for the client\'s own view, guarded by its `isEntity` flag. test/core/entity-body-frames.test.js places it in its own table with the same reason'
  }],
  ['hurt_animation', {
    reason: 'one hurt tilt for one entity: a beat'
  }],
  ['login', {
    reason: 'the play login. The join prefix replays it verbatim, and a client already in play reads a second one as a new session (the `chunk_batch_start` note in src/core/clientbound-policy.js)'
  }],
  ['low_disk_space_warning', {
    reason: 'a warning with no fields: nothing is kept, and a replay of it would warn again'
  }],
  ['open_book', {
    reason: 'the client\'s own hand opens a book: a request'
  }],
  ['open_sign_entity', {
    reason: 'the sign editor opens at a position: an action on the client\'s screen'
  }],
  ['player_remove', {
    reason: 'the uuids a tab-list removal names. The records it removes are not held here either: `player_info` is live-only (#1027)'
  }],
  ['recipe_book_remove', {
    reason: 'the recipe ids the client\'s book drops: a removal from a list the client keeps, keyed by ids this cache does not hold'
  }],
  ['rel_entity_move', {
    reason: 'one entity\'s position delta for a tick. It is additive, so a slot would replay the last step and none it built on (#35)'
  }],
  ['server_data', {
    reason: 'the server\'s motd and icon, which the client read before it connected. A replay states the entry it is already in'
  }],
  ['server_links', {
    reason: 'the 26.2 table maps this name and spells no payload for it, so the rule reads no field and cannot acquit it by shape. It is the links the pause menu lists, stated once'
  }],
  ['set_passengers', {
    reason: 'an entity\'s riders. The entity domain\'s merge set holds it (`ENTITY_GENERIC_FRAMES`, src/core/join-synth.js), because the order the attribution frames were captured in is what a rider needs (#222)'
  }],
  ['set_title_subtitle', {
    reason: 'the subtitle text. The title screen times itself out on the client\'s clock, so a replay would show a line the session finished with'
  }],
  ['set_title_text', {
    reason: 'the title text, with the same transient life as its subtitle'
  }],
  ['set_title_time', {
    reason: 'the three timings of the title the client is showing: they describe a screen the client may already have finished'
  }],
  ['sound_effect', {
    reason: 'one sound at a position: played once, and a replay would play it again'
  }],
  ['step_tick', {
    reason: 'a debug command to advance the tick loop: an instruction, not a value'
  }],
  ['stop_sound', {
    reason: 'a sound the client stops, by source or by name: an event'
  }],
  ['test_instance_block_status', {
    reason: 'a game-test block\'s status: a dev-tool reading of one block'
  }],
  ['vehicle_move', {
    reason: 'an absolute vehicle position, which the newest frame states. It is a per-tick move, which #35 keeps out of the entity domain, so the ring replays the last one'
  }],
  ['world_event', {
    reason: 'one effect at one position (a door, a dispenser, a portal): a beat'
  }],
  ['world_particles', {
    reason: 'particles at a position: a burst, and a replay would emit it again'
  }]
])

// The frames the same rule flags that do not belong in the ring: each states one value per
// player, or one value per key, and any traffic can evict it. #1236 decides each slot.
//
// A ticket number here is for a reader. The case does not read GitHub, because the gate
// runs offline: what it reads is the frame. A slot that lands takes its frame out of
// `generic`, and the row fails until it moves.
export const GENERIC_CANDIDATES = new Map([
  ['camera', {
    ticket: 1236,
    reason: 'one camera entity id per player, and the newest frame replaces it. A replay that lost it leaves the camera on the body instead of the entity the session was watching'
  }],
  ['close_window', {
    ticket: 1236,
    reason: 'closes one window. The inventory domain keys contents by window and slot, so the close is a ring frame beside them, and a replay that lost it keeps a window the server shut'
  }],
  ['craft_progress_bar', {
    ticket: 1236,
    reason: 'the furnace\'s burn and cook progress, one value per (window, property). A replay that lost it draws the bar at zero over contents it does carry'
  }],
  ['difficulty', {
    ticket: 1236,
    reason: 'the player\'s difficulty and its lock, one value pair. A mapper field is not a container, so the rule flags it, and a replay that lost it states the difficulty the session left'
  }],
  ['game_rule_values', {
    ticket: 1236,
    reason: 'the whole game-rule list. The client reads gamerules for its own predictions, and a replay that lost the list runs on its defaults'
  }],
  ['game_test_highlight_pos', {
    ticket: 1236,
    reason: 'the game-test highlight\'s position pair, one value the newest frame replaces. A replay that lost it draws no highlight'
  }],
  ['initialize_world_border', {
    ticket: 1236,
    reason: 'the border a session starts with: centre, diameters and warning times. A replay that lost it draws the vanilla default border'
  }],
  ['open_horse_window', {
    ticket: 1236,
    reason: 'opens a horse\'s inventory. The inventory domain keys contents by window and slot, and a replay that lost the open carries slots for a window the client never received'
  }],
  ['open_window', {
    ticket: 1236,
    reason: 'opens one window, which is the transition the inventory domain\'s contents belong to. A replay that lost it carries slots for a window the client never opened'
  }],
  ['player_rotation', {
    ticket: 1236,
    reason: 'the player\'s own look, one pair. A respawn or a teleport restates it, and between those the ring is all a replay has'
  }],
  ['playerlist_header', {
    ticket: 1236,
    reason: 'the tab list\'s header and footer, one pair per player. A replay that lost it shows an unbranded tab list'
  }],
  ['recipe_book_settings', {
    ticket: 1236,
    reason: 'four per-book settings (open, filtering). A replay that lost them states the client\'s defaults'
  }],
  ['reset_score', {
    ticket: 1236,
    reason: 'one scoreboard entry reset. The scoreboard is state the client draws, and the ring can evict the reset while it still holds the value'
  }],
  ['respawn', {
    ticket: 1236,
    reason: 'the session\'s current world: `SpawnInfo` carries the dimension, its seed and the game mode, and `push` flushes the entity domain on it. A replay that lost it rebuilds the new world\'s chunks onto a client still in the old dimension'
  }],
  ['scoreboard_display_objective', {
    ticket: 1236,
    reason: 'which objective each display slot shows. A replay that lost it draws no sidebar'
  }],
  ['scoreboard_score', {
    ticket: 1236,
    reason: 'one scoreboard entry\'s value. The ring can evict it, and a replay then draws the entry without its number'
  }],
  ['select_advancement_tab', {
    ticket: 1236,
    reason: 'the advancement tab the player last opened: one string per player'
  }],
  ['set_cooldown', {
    ticket: 1236,
    reason: 'one item group\'s cooldown. A replay that lost it lets the client offer an item the session put on cooldown'
  }],
  ['set_cursor_item', {
    ticket: 1236,
    reason: 'the cursor slot\'s contents. The inventory domain keys `set_slot` by window and slot, and the cursor is a slot, so the ring is a stopgap for this one'
  }],
  ['set_player_inventory', {
    ticket: 1236,
    reason: 'one player-inventory slot\'s contents: the same `set_slot` shape the inventory domain already keys, filed in the ring'
  }],
  ['set_projectile_power', {
    ticket: 1236,
    reason: 'one projectile\'s acceleration power, keyed by the power id the game test names. A replay that lost it states the client\'s default'
  }],
  ['set_ticking_state', {
    ticket: 1236,
    reason: 'the tick rate and the frozen flag, one pair. A replay that lost it runs the tick loop the session left'
  }],
  ['simulation_distance', {
    ticket: 1236,
    reason: 'the simulation distance the player was told: one number, and a replay that lost it states the client\'s default'
  }],
  ['spawn_position', {
    ticket: 1236,
    reason: 'the player\'s compass target and spawn angle, one position pair per world'
  }],
  ['update_light', {
    ticket: 1236,
    reason: 'one chunk\'s light, keyed by chunkX and chunkZ. The chunk domain keys `map_chunk` the same way, so the ring is a stopgap for a replay that would otherwise carry dark terrain'
  }],
  ['update_view_distance', {
    ticket: 1236,
    reason: 'the view distance the client was told, one number. A replay that lost it states the client\'s default rather than the square #1132 reconciles chunks against'
  }],
  ['world_border_center', {
    ticket: 1236,
    reason: 'the border\'s centre, one pair. A replay that lost it draws the border where the session left it'
  }],
  ['world_border_lerp_size', {
    ticket: 1236,
    reason: 'the border\'s two diameters and its speed while it shrinks: one value the newest frame replaces'
  }],
  ['world_border_size', {
    ticket: 1236,
    reason: 'the border\'s diameter, one number'
  }],
  ['world_border_warning_delay', {
    ticket: 1236,
    reason: 'how long the border is drawn before it moves: one number'
  }],
  ['world_border_warning_reach', {
    ticket: 1236,
    reason: 'how far outside the border the warning starts: one number'
  }]
])

export const DOMAINS = ['prefix', 'config', 'chunk', 'block', 'entity', 'inventory', 'latest', 'generic']

// Classify one clientbound play frame.
export function classifyPlay (name) {
  if (!clientboundPolicy('play', name).cache) return { domain: 'drop', op: 'discard' }
  if (name === 'map_chunk') return CHUNK_OP
  if (name === 'unload_chunk') return UNLOAD_OP
  if (BLOCK_FRAMES.has(name)) return { domain: 'block', op: 'append' }
  if (ENTITY_FRAMES.has(name)) return { domain: 'entity', op: 'append' }
  if (INVENTORY_FRAMES.has(name)) return { domain: 'inventory', op: 'set' }
  if (LATEST_FRAMES.has(name)) return { domain: 'latest', op: 'set' }
  return { domain: 'generic', op: 'append' }
}

// Classify one clientbound configuration frame. Names the policy does not
// classify fail closed (drop), so a protocol bump cannot silently replay a
// new connection-control frame.
export function classifyConfig (name) {
  if (!clientboundPolicy('configuration', name).cache) return { domain: 'drop', op: 'discard' }
  return { domain: 'config', op: 'append' }
}

export function createStateCache (overrides = {}) {
  const opts = {
    maxPrefix: 8192,
    maxConfig: 1024,
    maxChunks: 1024,
    maxBlocks: 2048,
    maxEntities: 2048,
    // How many slots one entity may hold before the whole entity is dropped. The
    // protocol defines 43 metadata indexes, 8 whole-value frames, and one slot
    // per effect id, so 128 clears any real body and still catches a stream that
    // is not entity state at all. maxEntityFrames is what caps the memory.
    maxEntitySlots: 128,
    // The slots the whole domain may hold. Without it the worst case is
    // maxEntities x maxEntitySlots, which is 64 times the frame ring this
    // replaced (#213). Typical traffic is about 12 slots per body, so 2048
    // bodies fit here with room.
    maxEntityFrames: 32768,
    maxInventories: 32,
    maxInventorySlots: 512,
    // #1213: how many slots one selector-keyed name may hold before the least
    // recently written reason is dropped. The bound is per name, never across names,
    // so a reason stream cannot evict the health or the abilities a replay needs. The
    // widest selector the domain holds is game_state_change's reason, and
    // GAME_STATE_REASONS is the list of which of its values are state (#1218), so 64
    // clears any real stream. A reason the table does not name never reaches this map at
    // all, so what the bound catches is a mapper that grows past it, not a backend that
    // invents reasons. A name with no selector holds one slot, so the bound can only bite
    // a selectored name.
    maxLatestSlots: 64,
    maxGeneric: 512,
    blockBreakFrames: false, // dig animations are transient noise unless asked for
    ...overrides
  }

  // #1132: the largest chunk bound a backend's play login stated for this session, which is the
  // square this session's chunks were captured in. Two things it is not: `opts.maxChunks`, which
  // is also the configured ceiling and therefore not a statement about how far a server sends; and
  // the previous session's number, because `reset()` clears it with the chunks it describes.
  // `join-synth.restateViewRadius` holds the rule and its reason.
  let statedBound = 0

  const prefix = []
  const config = []
  const chunks = new Map() // 'x,z' -> {name, buffer, data}
  // Inventory state splits in two: the latest full window frame (`window_items`)
  // per window, and the latest per-slot update (`set_slot`) per window+slot.
  // A single map keyed by windowId would let one set_slot overwrite the full
  // window frame, so an attaching client would replay one slot and no base.
  const inventoryBase = new Map() // windowId -> {name, buffer, data}
  const inventorySlots = new Map() // 'windowId:slot' -> {name, buffer, data}
  // #1213: frame name -> Map<slot, entry>. A name with no selector has one slot,
  // because one value per player is the whole state; a name with a selector has
  // one slot per selector value, because two reasons are two unrelated states
  // that happened to share a name.
  const latest = new Map()
  // #213: entity state by entity and slot, not by arrival order.
  //
  // `entity_metadata` is a map of indexes: the client merges each `{key, value}`
  // pair into the body it holds, and a frame carries only the indexes it
  // changed. The newest frame for index 5 therefore says nothing about index 6,
  // and a FIFO over frames is the wrong shape: metadata and move traffic filled
  // it and evicted `spawn_entity`, so a reattaching client got a body it never
  // spawned, or none at all.
  //
  // A slot is one addressable piece of an entity's state, and a slot holds the
  // raw frame the backend sent, buffer included, so the replay replays bytes:
  // this domain locates an index, it never rebuilds a frame. Where a slot is:
  //
  //   entity_metadata          one slot per metadata index (`metadata:<key>`)
  //   entity_effect,           one slot per effect id (`effect:<id>`), holding
  //   remove_entity_effect     the newest frame about that effect: the add and
  //                            the removal are one slot, so no bound can replay
  //                            them in the wrong order or keep only one (#222)
  //   entity_destroy,          `destroy`: the frame stays beside the body it
  //   remove_entities          ends, so a replay applies the removal after it
  //   any other entity frame   the frame name, because it carries the whole
  //                            value: a spawn, a teleport, a velocity
  const entities = new Map() // entityId -> Map<slot, entry>
  // A removal for a body the cache never held has no record to write to: every
  // entity the join prefix spawned is in that position, because the prefix is
  // replayed verbatim and the domain never saw the spawn. Creating a record per
  // such id would let the removals of a busy world evict the bodies that are
  // still alive, so the frames wait here instead, bounded, still naming the ids
  // they remove.
  const removals = []
  // The ids whose record a bound dropped. A later metadata frame cannot rebuild
  // that body, and replaying it would hand a client a body with no spawn, which
  // is the defect. Only a spawn starts one again.
  const droppedEntities = new Map() // entityId -> true, least recently dropped first
  // The slots the domain holds, so the frame bound costs no scan.
  let entitySlotCount = 0
  const rings = { block: [], generic: [] }

  const metrics = {
    framesCached: 0,
    framesDropped: 0,
    // #1218: a frame the reason table refuses lands in framesDropped, which is what the
    // page's `bodies[].framesDropped` row means ("frames this body's cache discarded
    // instead of keeping"). The sum that row states stays true: every frame the cache is
    // offered still falls in framesCached or framesDropped. A counter of its own was
    // written and removed for #1218, because nothing would have found it; CACHE_INTERNAL
    // above is where a new one has to land now (#1231).
    overflows: { prefix: 0, config: 0, chunk: 0, block: 0, entity: 0, entityDepth: 0, entityFrames: 0, generic: 0 },
    evictions: { inventory: 0, latest: 0 },
    entityFlushes: 0,
    // Entity frames the cache ignored because the bound had already dropped the
    // body they are about (#213, and #218 measures the same gap).
    entitySuppressed: 0,
    warmComplete: 0,
    warmFallback: 0,
    restores: 0
  }

  let warm = false
  let frameSeq = 0
  // #87: how many chunk frames this session's cache accepted, whichever domain
  // they landed in. Before warm a chunk frame joins the join prefix and after
  // warm the chunk ring, so the ring's size alone says nothing about whether the
  // target ever sent terrain. This is a "did the target send any" count, not a
  // measure of what the cache still holds: an unload or an eviction does not
  // decrement it. A caller deciding whether a client can be released reads
  // deliverableChunks below (#399).
  let chunkFrames = 0

  function ringPush (domain, entry) {
    const ring = rings[domain]
    // Each ring has its own bound: the block ring is the largest, and folding it
    // into maxGeneric silently capped it at 512 by default.
    const max = domain === 'block' ? opts.maxBlocks : opts.maxGeneric
    ring.push(entry)
    while (ring.length > max) {
      ring.shift()
      metrics.overflows[domain]++
    }
  }

  // Chunk frames disagree on field names: map_chunk carries x/z, unload_chunk
  // carries chunkX/chunkZ. Key on both or every unload is a silent no-op and a
  // reattach replays terrain the server already dropped.
  function chunkKey (data = {}) {
    const x = data.x ?? data.chunkX
    const z = data.z ?? data.chunkZ
    return `${x},${z}`
  }

  // #399: the chunk keys a replay would still leave a client holding, which is the
  // answer to "is there terrain to release a client on". Derived from the two
  // structures the replay reads, so no third copy of the rule can drift from them.
  // The join prefix replays verbatim in capture order, so the newest frame about a
  // key is the one the client ends up with and an unload after a set cancels it.
  // The chunk ring replays after the prefix and holds sets only (an unload deletes
  // its entry), so its keys are live whatever the prefix said. Nothing else can
  // answer this: chunkFrames counts whatever arrived.
  function deliverableChunks () {
    const live = new Set()
    for (const entry of prefix) {
      if (entry.name === 'map_chunk') live.add(chunkKey(entry.data))
      else if (entry.name === 'unload_chunk') live.delete(chunkKey(entry.data))
    }
    for (const key of chunks.keys()) live.add(key)
    return live.size
  }

  // The entity ids one entity-domain frame is about. `entity_destroy` names
  // several in one frame; every other name the policy routes here carries one.
  function entityIds (data = {}) {
    if (Array.isArray(data.entityIds)) return data.entityIds
    return data.entityId === undefined ? [] : [data.entityId]
  }

  // The slots one entity frame occupies. Every branch reads a field the backend
  // leg already decoded, so nothing here parses a buffer.
  function entitySlots (name, data = {}) {
    if (name === 'entity_metadata') {
      const metadata = Array.isArray(data.metadata) ? data.metadata : Object.values(data.metadata ?? {})
      const indexes = metadata.map(entry => entry?.key).filter(key => key !== undefined)
      // A frame that names no index belongs to no slot. One shared slot keeps
      // the newest frame of that shape instead of dropping it.
      return indexes.length === 0 ? ['metadata'] : indexes.map(key => `metadata:${key}`)
    }
    if (name === 'entity_effect' || name === 'remove_entity_effect') {
      return [`effect:${data.effectId ?? data.effect ?? 'unknown'}`]
    }
    if (name === 'entity_destroy' || name === 'remove_entities') return ['destroy']
    return [name]
  }

  function isRemoval (name) {
    return name === 'entity_destroy' || name === 'remove_entities'
  }

  // A spawn is what gives a body a model, so it is the one frame that starts a
  // record the bound dropped. `add_entity` is the pre-rename spelling of the
  // same frame.
  function isSpawn (name) {
    return name === 'spawn_entity' || name === 'add_entity'
  }

  // Write one entity frame into its records. push and restore share this, so the
  // keying rule cannot drift between the two. Returns the ids it covered; a
  // removal that covers none waited in `removals` instead.
  function placeEntity (entry) {
    const ids = entityIds(entry.data)
    if (ids.length === 0) ids.push('unknown') // an id-less frame still replays
    // A removal is about the bodies it names, and the cache only holds one it
    // can write to. One frame naming a live body and a dead one still removes
    // both: the buffer carries every id.
    const covered = isRemoval(entry.name) ? ids.filter(id => entities.has(id)) : ids
    if (covered.length === 0) {
      removals.push(entry)
      while (removals.length > opts.maxEntities) {
        removals.shift()
        metrics.overflows.entity++
      }
      return covered
    }
    const slots = entitySlots(entry.name, entry.data)
    for (const id of covered) {
      const record = entities.get(id) ?? new Map()
      // Re-insert, so the map's order stays "least recently updated first".
      entities.delete(id)
      for (const slot of slots) {
        if (!record.has(slot)) entitySlotCount++
        record.set(slot, entry)
      }
      entities.set(id, record)
    }
    return covered
  }

  // Drop one record and remember the id, so a later frame cannot rebuild a body
  // with no spawn behind it.
  function forgetEntity (id) {
    const record = entities.get(id)
    if (record === undefined) return
    entitySlotCount -= record.size
    entities.delete(id)
    droppedEntities.delete(id)
    droppedEntities.set(id, true)
    // The memory of a dropped id is bounded too: forgetting one costs an orphan
    // frame later, never a lost body.
    while (droppedEntities.size > opts.maxEntities) {
      droppedEntities.delete(droppedEntities.keys().next().value)
    }
  }

  // Enforce the domain's bounds, in this order: one entity's depth (the whole
  // entity goes, never its head), the entity count, then the slots the domain
  // holds (the worst case is a number, not a product). `ids` is what the frame
  // just wrote, so the depth check costs nothing per frame.
  function boundEntities (ids) {
    for (const id of ids) {
      const record = entities.get(id)
      if (record === undefined || record.size <= opts.maxEntitySlots) continue
      forgetEntity(id)
      metrics.overflows.entityDepth++
    }
    while (entities.size > opts.maxEntities) {
      forgetEntity(entities.keys().next().value)
      metrics.overflows.entity++
    }
    while (entitySlotCount > opts.maxEntityFrames && entities.size > 1) {
      forgetEntity(entities.keys().next().value)
      metrics.overflows.entityFrames++
    }
  }

  // Store one entity frame within the bounds, and keep it out of the domain
  // entirely when its body is already gone: metadata for a body with no spawn
  // replays as a body the client cannot model.
  function pushEntity (entry) {
    const ids = entityIds(entry.data)
    const spawn = isSpawn(entry.name)
    if (!spawn && ids.length > 0 && ids.every(id => droppedEntities.has(id))) {
      metrics.entitySuppressed++
      return
    }
    if (spawn) for (const id of ids) droppedEntities.delete(id)
    boundEntities(placeEntity(entry))
  }

  // Every stored entity frame once, in capture order: a metadata frame writes one
  // slot per index but is one frame, and a removal can sit in several records, so
  // the list is deduplicated by entry and sorted by the sequence each one carries.
  // join-synth merges it with the generic move frames by `seq`, so the order has
  // to come from the sequence rather than from the map.
  function entityFrames () {
    const seen = new Set()
    const frames = []
    for (const entry of removals) {
      seen.add(entry)
      frames.push(entry)
    }
    for (const record of entities.values()) {
      for (const entry of record.values()) {
        if (seen.has(entry)) continue
        seen.add(entry)
        frames.push(entry)
      }
    }
    return frames.sort(compareCapture)
  }

  // A frame without a sequence keeps its place: the sort is stable, and a
  // hand-built snapshot is the only source of one.
  function compareCapture (a, b) {
    const left = Number.isFinite(a?.seq) ? a.seq : Number.POSITIVE_INFINITY
    const right = Number.isFinite(b?.seq) ? b.seq : Number.POSITIVE_INFINITY
    if (left === right) return 0
    return left < right ? -1 : 1
  }

  // A world change voids every entity id the client holds: a play `login` is a
  // new session, and `respawn` carries the new dimension (26.x has no separate
  // dimension-change frame). Nothing else in the pipeline sees either one, and a
  // record that survived a respawn would replay the last dimension's bodies into
  // the new one.
  function flushEntities (reason = 'flush') {
    const flushed = entities.size
    entities.clear()
    removals.length = 0
    droppedEntities.clear()
    entitySlotCount = 0
    if (flushed > 0) metrics.entityFlushes++
    return { flushed, reason }
  }

  // The slot one latest frame occupies (#1213). A name in LATEST_SELECTORS is a
  // family of unrelated frames, so the slot is the selector's values joined; a
  // name with no selector is one value per player, and its slot is the name, which
  // is exactly the key the domain used before it had a second one.
  //
  // A frame whose selector field is missing keeps one shared slot, the way an entity
  // frame naming no metadata index does, and the newest frame of that shape wins in it.
  // That holds for a name whose selector values are all state. It does not hold for
  // `game_state_change`, whose selector is a reason: a frame with no reason is refused
  // in `push` before it reaches this function, because a frame this cache cannot name is
  // not a value it keeps (#1218).
  //
  // The value is keyed as the leg decoded it, so a fake that spells a mapper by its
  // number and a live leg that spells it by its name occupy two slots. That costs a slot
  // and never the order, because a replay states the newest of them last.
  function latestSlot (name, data = {}) {
    const row = LATEST_SELECTORS.get(name)
    if (row === undefined) return name
    return name + ':' + (data?.[row.select] ?? 'unknown')
  }

  // Write one latest frame into its slot. push and restore share this, so the
  // keying rule cannot drift between the two — the same reason the entity domain
  // has one `placeEntity` for both (#213).
  function placeLatest (entry) {
    let slots = latest.get(entry.name)
    if (slots === undefined) {
      slots = new Map()
      latest.set(entry.name, slots)
    }
    const slot = latestSlot(entry.name, entry.data)
    slots.delete(slot) // refresh the slot, so the bound drops the least recently written
    slots.set(slot, entry)
    return slots
  }

  // The bound is per name (#1213). One slot per name for a name that is one value
  // per player, so the bound cannot bite it; one slot per reason for a name that
  // carries a family, and the least recently written reason goes once the name is
  // past its cap.
  function boundLatest (name, slots) {
    if (!LATEST_SELECTORS.has(name)) return
    while (slots.size > opts.maxLatestSlots) {
      slots.delete(slots.keys().next().value)
      metrics.evictions.latest++
    }
  }

  // The latest frames as one flat list, in capture order. Every slot holds its
  // newest frame, so ordering by the sequence those frames carry is the order the
  // slots were last written — and for a name with no selector it is exactly the
  // order that name replayed in while the domain was keyed by name alone, which is
  // why #1213 changes no replay order any client depended on.
  function latestFrames () {
    const frames = []
    for (const slots of latest.values()) {
      for (const entry of slots.values()) frames.push(entry)
    }
    return frames.sort(compareCapture)
  }

  // The slots the domain holds, which is the memory it spends and what
  // stats().sizes.latest reports as frames. Derived from the map rather than
  // counted beside it, so no second copy of the rule can drift.
  function latestSlotCount () {
    let count = 0
    for (const slots of latest.values()) count += slots.size
    return count
  }

  function boundedInsert (map, key, entry, max, overflowKind) {
    if (map.has(key)) map.delete(key) // refresh insertion order
    map.set(key, entry)
    while (map.size > max) {
      const oldest = map.keys().next().value
      map.delete(oldest)
      metrics.evictions[overflowKind]++
    }
  }

  // A window base evicted without its slot updates would replay orphan slots
  // against a window the client never received, so evict the pair together.
  function insertInventoryBase (windowId, entry) {
    if (inventoryBase.has(windowId)) inventoryBase.delete(windowId)
    inventoryBase.set(windowId, entry)
    while (inventoryBase.size > opts.maxInventories) {
      const oldest = inventoryBase.keys().next().value
      inventoryBase.delete(oldest)
      for (const [key, slot] of inventorySlots) {
        if (slot.windowId === oldest) inventorySlots.delete(key)
      }
      metrics.evictions.inventory++
    }
  }

  // state: 'configuration' | 'play'. data: decoded fields for keys (optional).
  // Returns { cached, domain, warmed } for logging/tests.
  function push (state, name, buffer, data = {}) {
    if (state === 'play' && (name === 'login' || name === 'respawn')) flushEntities(name)
    const classification = state === 'configuration' ? classifyConfig(name) : classifyPlay(name)
    const entry = { name, buffer, data, seq: ++frameSeq }
    let cached = false

    if (classification.domain === 'drop') {
      metrics.framesDropped++
      return { cached: false, domain: 'drop', warmed: warm }
    }

    // #1218: a reason the client plays is not a value it keeps, so the warm domain
    // holds no slot for it and a later attach is not shown the event again. The frame
    // still crosses live: this answer is the cache's, and the policy's answer about
    // the name is unchanged. Before warm the frame joins the verbatim join prefix,
    // which this rule does not reach (the note on GAME_STATE_REASONS says why, and
    // #1229 owns that hole).
    //
    // The answer names the domain the name belongs to rather than `drop`, because the
    // name is state and this frame is not: nothing is stored, and a caller can still
    // read what the policy said about the name.
    if (warm && name === REASON_KEYED_FRAME && !gameStateReasonKept(data?.reason)) {
      metrics.framesDropped++
      return { cached: false, domain: 'latest', warmed: warm }
    }

    metrics.framesCached++
    // An unload removes terrain and adds none, so only the set op counts.
    if (classification.domain === 'chunk' && classification.op === 'set') chunkFrames++

    if (classification.domain === 'prefix') {
      // Join prefix: captured verbatim until warm. Bounded; an oversized join
      // eats its own tail and is counted, never silent.
      prefix.push(entry)
      while (prefix.length > opts.maxPrefix) {
        prefix.shift()
        metrics.overflows.prefix++
      }
      cached = true
    } else if (classification.domain === 'config') {
      config.push(entry)
      while (config.length > opts.maxConfig) {
        config.shift()
        metrics.overflows.config++
      }
      cached = true
    } else if (!warm) {
      // All domain behavior only starts once the join prefix is warm.
      prefix.push(entry)
      while (prefix.length > opts.maxPrefix) {
        prefix.shift()
        metrics.overflows.prefix++
      }
      cached = true
    } else {
      switch (classification.domain) {
        case 'chunk':
          if (classification.op === 'remove') {
            chunks.delete(chunkKey(data))
          } else {
            const key = chunkKey(data)
            if (chunks.has(key)) chunks.delete(key) // refresh insertion order
            chunks.set(key, entry)
            while (chunks.size > opts.maxChunks) {
              const oldest = chunks.keys().next().value
              chunks.delete(oldest)
              metrics.overflows.chunk++
            }
          }
          cached = true
          break
        case 'block':
          if (!(name === 'block_break_animation' && !opts.blockBreakFrames)) {
            ringPush('block', entry)
          }
          cached = true
          break
        case 'entity':
          pushEntity(entry)
          cached = true
          break
        case 'inventory':
          entry.windowId = data.windowId ?? 'main'
          if (name === 'window_items') {
            insertInventoryBase(entry.windowId, entry)
          } else {
            const key = `${entry.windowId}:${data.slot ?? 'cursor'}`
            boundedInsert(inventorySlots, key, entry, opts.maxInventorySlots, 'inventory')
          }
          cached = true
          break
        case 'latest':
          boundLatest(name, placeLatest(entry))
          cached = true
          break
        case 'generic':
          ringPush('generic', entry)
          cached = true
          break
      }
    }

    // Warm completes at chunk_batch_finished: the join sequence is pinned
    // through the first full chunk batch (same marker as the protocol spike).
    if (!warm && classification.domain !== 'config' && name === 'chunk_batch_finished') {
      warm = true
      metrics.warmComplete++
    }

    return { cached, domain: classification.domain, warmed: warm }
  }

  // Live-leg fallback for backends that stream chunks unbatched (empirically:
  // Paper 26.x never sends chunk_batch_finished to a protocol-leg client):
  // the join prefix is declared pinned at the CURRENT edge so the cache moves
  // to warm-domain behavior (recency per chunk, bounded rings) instead of
  // growing the prefix until eviction eats the login frame. Pure state
  // mutation, counted separately; the marker path is untouched. Caller owns
  // the decided-ness (the orchestrator's grace policy).
  function forceWarm () {
    if (warm) return { forced: false, warm }
    warm = true
    metrics.warmFallback++
    return { forced: true, warm }
  }

  // Grouped snapshot for join synthesis. Ordering across warm domains is
  // chunk -> block -> entity -> inventory -> latest -> generic; within each
  // domain it is capture/recency order, except that the entity domain is a
  // keyed map, so its entries are rebuilt in capture order before they leave.
  // Cross-domain interleaving is deliberately flattened (see
  // docs/product-core.md limits).
  //
  // Inventory replays the newest full window frame first, then only the
  // per-slot updates captured after it. Slots from before that frame are
  // already inside it, and replaying their older stateId after it would
  // desync the client's container state.
  function inventoryFrames () {
    const frames = []
    const based = new Set()
    for (const base of inventoryBase.values()) {
      frames.push(base)
      based.add(base.windowId)
      for (const slot of inventorySlots.values()) {
        if (slot.windowId === base.windowId && slot.seq > base.seq) frames.push(slot)
      }
    }
    // A window that only ever sent set_slot frames keeps its latest slots.
    for (const windowId of new Set([...inventorySlots.values()].map(slot => slot.windowId))) {
      if (based.has(windowId)) continue
      for (const slot of inventorySlots.values()) {
        if (slot.windowId === windowId) frames.push(slot)
      }
    }
    return frames
  }

  // The whole cache as one value. `warm` and `frameSeq` travel with it so
  // restore() can put the cache back exactly as it was: a restored cache that
  // lost the warm flag would file every new frame into the join prefix, and a
  // reset sequence number would reorder the entity/generic merge that
  // join-synth builds on capture order.
  function snapshot () {
    return {
      warm: warm,
      frameSeq: frameSeq,
      chunkFrames: chunkFrames,
      // #1132: the square this session's chunks were captured in, as the radius a replay states.
      // The replay reconciles the client's square with the square the cache was asked to hold
      // rather than with what a backend last said, so the number travels with the cut. Null when
      // no login has stated a bound, or when the one it stated is too small to hold a square at
      // all: a cache with no square states none.
      viewRadius: viewDistanceForBound(statedBound),
      config: [...config],
      prefix: [...prefix],
      chunks: [...chunks.values()],
      blocks: [...rings.block],
      entities: entityFrames(),
      // The ids a bound dropped, so a restore keeps suppressing the frames that
      // would rebuild a body with no spawn behind it.
      entityDropped: [...droppedEntities.keys()],
      inventories: inventoryFrames(),
      latest: latestFrames(),
      generic: [...rings.generic]
    }
  }

  function stats () {
    // The memory the chunk ring actually holds. Sizes drive the raise decision;
    // this is the measurement #18 records (optimization is deferred).
    let chunkBytes = 0
    for (const entry of chunks.values()) chunkBytes += entry.buffer?.length ?? 0
    return {
      warm,
      chunkBound: opts.maxChunks,
      chunkBytes,
      // Chunk frames this session's cache accepted, in the prefix or the ring
      // (#87). Zero means the target has sent no terrain at all.
      chunkFrames,
      // The chunk keys a replay still delivers (#399): the terrain a released
      // client lands in. chunkFrames says whether the target ever sent any, this
      // says whether any is still there.
      deliverableChunks: deliverableChunks(),
      // The slots the entity domain holds. One metadata frame can occupy several,
      // so this is the memory the bound actually spends, not a frame count.
      entitySlots: entitySlotCount,
      // The removals waiting for a body the cache never held.
      entityRemovals: removals.length,
      // The ids a bound dropped, and the frames suppressed because of it.
      entitiesDropped: droppedEntities.size,
      sizes: {
        prefix: prefix.length,
        config: config.length,
        chunks: chunks.size,
        blocks: rings.block.length,
        entities: entities.size,
        inventories: inventoryBase.size + inventorySlots.size,
        // Frames, not names: a selectored name holds one frame per selector (#1213).
        latest: latestSlotCount(),
        generic: rings.generic.length
      },
      metrics
    }
  }

  // #18: the backend advertises its view distance in the play login, and the
  // ring must hold the whole view. Raise only: lowering would evict chunks a
  // later attach still needs, and the value is sticky across reset() because
  // the next connection to the same backend needs the same room.
  //
  // #1132: never lowering is a fact about the ring's memory, not about the client's square, and
  // the square a replay states is read from the bound a login named (`statedBound`) rather than
  // from `opts.maxChunks`. The named bound is therefore recorded whether or not it also raises
  // the memory, since `opts.maxChunks` is often the larger of the two and a configured ceiling
  // is not a statement about how far a server sends. It is cleared with the session, so a square
  // is never carried over the chunks it was measured on. `join-synth.restateViewRadius` holds the
  // rule, its reason, and what a client sees when the two differ.
  function raiseChunkBound (bound) {
    if (!Number.isInteger(bound) || bound < 1) return opts.maxChunks
    if (bound > opts.maxChunks) opts.maxChunks = bound
    if (bound > statedBound) statedBound = bound
    return opts.maxChunks
  }

  // The inverse of snapshot() (#22): put a captured cache back, entry order
  // and sequence numbers intact. It clears first, so a failed snapshot cannot
  // leave part of the previous session behind. Bounds are not re-applied: the
  // snapshot came from this cache, so it already fits. That covers `viewRadius`
  // too (#1132): the square travels with the chunks, and `reset()` cleared the one
  // it described. A restore into another cache is the caller's to reconcile, and
  // today the only caller restores this cache's own snapshot (src/core/transfer.js).
  function restore (snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('restore requires a snapshot from snapshot()')
    }
    for (const key of ['config', 'prefix', 'chunks', 'blocks', 'entities', 'inventories', 'latest', 'generic']) {
      if (!Array.isArray(snapshot[key])) throw new TypeError(`snapshot.${key} must be an array`)
    }
    if (snapshot.entityDropped !== undefined && !Array.isArray(snapshot.entityDropped)) {
      throw new TypeError('snapshot.entityDropped must be an array')
    }

    reset()

    let maxSeq = 0
    const restored = []
    function keep (entry) {
      restored.push(entry)
      if (Number.isFinite(entry?.seq) && entry.seq > maxSeq) maxSeq = entry.seq
      return entry
    }

    for (const entry of snapshot.config) config.push(keep(entry))
    for (const entry of snapshot.prefix) prefix.push(keep(entry))
    for (const entry of snapshot.chunks) {
      keep(entry)
      const key = chunkKey(entry.data)
      if (chunks.has(key)) chunks.delete(key) // refresh insertion order
      chunks.set(key, entry)
    }
    for (const entry of snapshot.blocks) rings.block.push(keep(entry))
    // The bounds do not re-apply here: the snapshot came from this cache, so it
    // already fits. The entity map is rebuilt through the same keying push uses,
    // in capture order, which is also the order the map evicts in. A snapshot
    // taken before #213 carries no `entityDropped`, which reads as "nothing was
    // dropped".
    for (const entry of snapshot.entities) {
      keep(entry)
      placeEntity(entry)
    }
    for (const id of snapshot.entityDropped ?? []) droppedEntities.set(id, true)
    for (const entry of snapshot.inventories) {
      keep(entry)
      const windowId = entry.windowId ?? entry.data?.windowId ?? 'main'
      if (entry.name === 'window_items') {
        inventoryBase.set(windowId, entry)
      } else {
        inventorySlots.set(`${windowId}:${entry.data?.slot ?? 'cursor'}`, entry)
      }
    }
    // Rebuilt through the same keying push uses, so a restored snapshot cannot
    // land a reason in another reason's slot. A snapshot taken before #1213
    // carries at most one entry per name, which restores into that name's one slot.
    // The bound is not re-applied here, for the reason the entity domain's is not:
    // the snapshot came from this cache, so it already fits.
    // #1218: a played reason is not state, so a restore refuses one whatever the
    // snapshot's warm flag says. `push` refuses one only after warm, where volatile state
    // starts. The prefix is exempt either way: it replays verbatim, and the reason table
    // binds the warm domains.
    for (const entry of snapshot.latest) {
      if (entry?.name === REASON_KEYED_FRAME && !gameStateReasonKept(entry.data?.reason)) continue
      keep(entry)
      placeLatest(entry)
    }
    for (const entry of snapshot.generic) rings.generic.push(keep(entry))

    // A snapshot taken before warm restores as unwarm, so the join prefix
    // stays pinned exactly where it was.
    chunkFrames = Number.isFinite(snapshot.chunkFrames) ? snapshot.chunkFrames : 0
    warm = snapshot.warm !== false
    frameSeq = Number.isFinite(snapshot.frameSeq) && snapshot.frameSeq > maxSeq
      ? snapshot.frameSeq
      : maxSeq
    metrics.restores++
    return { restored: true, warm, frames: restored.length }
  }

  function reset () {
    prefix.length = 0
    config.length = 0
    chunks.clear()
    inventoryBase.clear()
    inventorySlots.clear()
    latest.clear()
    entities.clear()
    removals.length = 0
    droppedEntities.clear()
    entitySlotCount = 0
    rings.block.length = 0
    rings.generic.length = 0
    warm = false
    frameSeq = 0
    chunkFrames = 0
    // #1132: the square goes with the chunks it was measured on. A reset is a new session, and its
    // backend's play login states the square again.
    statedBound = 0
  }

  return { push, snapshot, restore, stats, reset, forceWarm, raiseChunkBound, flushEntities, get warm () { return warm } }
}

// Joined convenience: warm completion + unload handling already hold through a
// prefix that contains both map_chunk and unload_chunk frames (they replay in
// capture order, so an unload of a not-yet-replayed chunk is a no-op that the
// sequence then re-loads — harmless, and preserved in the prefix verbatim).
export const WARM_MARKER = 'chunk_batch_finished'
