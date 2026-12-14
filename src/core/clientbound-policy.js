// Clientbound policy: one decision table for every frame the puppet's backend
// connection can send.
//
// The front client is a separate connection authenticated as the attaching
// player. Some clientbound frames only make sense on the connection that
// received them: a `transfer` tells *that* client to reconnect elsewhere, a
// cookie belongs to *that* connection, a kick ends *that* session. Relaying
// one would move the human off the proxy as their own account (the
// 2026-11-08 Skyblock incident), store a server credential in the wrong
// cookie jar, or strand the client in a configuration phase the front does
// not serve.
//
// Six decisions:
//   state       cache it and relay/replay it (ordinary game state)
//   cache_only  keep it for an attach replay, never relay it live (`login`,
//               `chunk_batch_start`)
//   live_only   relay it while attached, never cache or replay it (chat,
//               per-request responses such as ping/nbt query answers)
//   control     relay it to the human that answers it, never cache or replay
//               it (control dialogs and the resource pack; a pending holder
//               keeps the one copy, #16, #98)
//   per_leg     owned by each connection, never crosses (keep-alive, position,
//               ping, bundle delimiters)
//   block       never crosses, never cached, never replayed
//
// Anything not listed is `block` with `unknown: true`, so a protocol bump that
// introduces a frame fails closed and is logged instead of silently reaching
// the front. test/core/clientbound-policy.test.js walks the vendored
// 26.2 protocol and fails when a name is not classified here.

export const DECISION = Object.freeze({
  STATE: 'state',
  CACHE_ONLY: 'cache_only',
  LIVE_ONLY: 'live_only',
  CONTROL: 'control',
  PER_LEG: 'per_leg',
  BLOCK: 'block'
})

// Control dialogs: the server asks the human a question (`show_dialog`) or
// withdraws it (`clear_dialog`), in play or in configuration. `code_of_conduct`
// is the configuration gate with the same shape.
//
// The human answers these, so a control frame is not connection control: it
// crosses to the client that answers it, and its answer goes back to the
// backend as the puppet's own frame. What a dialog with no client attached
// does is the pending holder's business (#16), and which dialog is the human's
// to answer is #20 and #21's. Never cached and never replayed: the holder keeps
// the one copy, so a replay would deliver a stale dialog beside it.
export const CONTROL_FRAMES = new Set([
  'show_dialog',
  'clear_dialog',
  'code_of_conduct'
])

// The resource pack is a control frame the human answers with
// `resource_pack_receive`, in play or in configuration (#98). The server sends
// the pack once and the puppet's own accept closes the round, so the copy the
// holder keeps is the only one a later client can receive. Ordinary state
// cannot carry it: a play-state pack lands in the 512-entry generic ring and is
// evicted about 90 s into a live session, which is the reported "no pack after
// a reattach". `remove_resource_pack` is the withdrawal, so it follows the same
// path and the two cannot disagree.
export const RESOURCE_PACK_FRAMES = new Set([
  'add_resource_pack',
  'remove_resource_pack'
])

// Every control frame, whichever holder owns it.
const CONTROL_ANY = [...CONTROL_FRAMES, ...RESOURCE_PACK_FRAMES]

// Never relayed to the front client. `hide_message` carries the puppet
// connection's message index, so relaying it would hide the wrong message.
//
// #1027: `tracked_waypoint` is here for the same reason as the rest, and it is
// the one gameplay frame in the set. It is a family keyed by waypoint id with
// TRACK, UNTRACK and UPDATE operations, and every client of this leg joins a
// session that is already running: the TRACKs it missed are gone, so the first
// live UPDATE it receives is a null map read and a disconnect
// (ClientWaypointManager.updateWaypoint, then "Network Protocol Error"). A
// spectator is the reported case and the driver has the same exposure, because
// an attach and a spectate both land mid-session.
//
// Withholding it from a spectator alone is the better answer for the driver's
// locator bar, and that is the front leg's per-channel set
// (src/legs/live-front.js, `bodyFrameWithheld`), which #1014 owns. Until then a
// session has no waypoints, which is the trade this ticket took: a locator bar
// is a nicety, a crash is not.
//
// #1028: `boss_bar` is the second family of that shape, and the same trade. It
// is keyed by bar uuid and carries an operation, and the client's overlay
// dereferences the bar every update names, so an update whose add it never
// received ends the session — the owner's report (2026-12-08) is that stack,
// and the row's reason in src/core/state-cache.js names the class that shows
// it. Whether the update came from a replay or from the live stream, the add it
// needed arrived before the client attached, so a live update is as fatal as a
// replayed one. A session therefore has no boss bar at all: a bar is a nicety, a
// crash is not.
//
// `bossbar` is the spelling the spike fakes use for the same state, and it is
// here beside the 26.2 name so a fake cannot replay the family the policy
// refuses.
export const PLAY_BLOCK = new Set([
  'transfer',
  'start_configuration',
  'kick_disconnect',
  'cookie_request',
  'store_cookie',
  'hide_message',
  'tracked_waypoint',
  'boss_bar',
  'bossbar'
])

// Relayed live, never cached: chat, answers to a request the *front* client
// made, and one frame whose family is an operation on a record the client keeps
// per id (#1027).
//
// `player_chat` is the server's signed chat. This table says it is a frame
// that may cross; the chat mode decides whether the session includes it, and
// the router applies that (#19). The split is deliberate: this table answers
// "what is this frame", and a mode is session configuration, not frame
// structure. The front leg's last-write gate therefore cannot see the mode, so
// the router is the one place that enforces it, and
// test/service/chat-send.test.js pins it there.
export const PLAY_LIVE_ONLY = new Set([
  'system_chat',
  'profileless_chat',
  'player_chat',
  'ping_response',
  'nbt_query_response',
  // #1027: the cache's replay from a bounded window keeps one frame per name, one
  // per selector where a name carries several (#1213), and none for a reason the
  // client plays (#1218). That is right only where a later frame supersedes the
  // earlier one. This one is
  // keyed by player uuid and carries ADD_PLAYER and seven UPDATE_* actions, so a
  // replay handed a spectator an UPDATE whose ADD the window had dropped. A
  // client ignores an update for a player it never met, and then skips the body
  // that follows, so the puppet itself does not render.
  //
  // player_info still crosses live, so the tab list moves while a client is
  // attached, and it is the driver's own tab list among others. The cache does
  // not keep it: one frame lists several players, so a domain keyed by uuid
  // would have to split a frame, and this tree relays bytes rather than
  // rebuilding frames. The ADD a body's spawn depends on is held outside the
  // cache instead and replayed in front of that body (#1030,
  // src/core/pending-player-info.js). The puppet's own entry is still the frame
  // the proxy writes per attach (#614, #618), and the backend's own textures
  // property is what makes that frame writable at all
  // (docs/transparency.md).
  //
  // tracked_waypoint does not cross at all: PLAY_BLOCK has the reason. The family
  // and its disposition per name are declared in src/core/state-cache.js
  // (KEYED_OPERATION_FRAMES), and test/core/state-cache.test.js holds this table
  // to it.
  //
  // #1028: `teams` and `scoreboard_objective` are the other two families of that
  // class, and here the client tolerates the half pair: an update for a team or
  // an objective it does not have is logged and dropped rather than
  // dereferenced, and the two rows name the class that shows it. So the live
  // frame is safe for both and only the replay is refused, which means a team or
  // an objective added while a client is attached arrives in full.
  //
  // What a spectator loses is the ones added before it attached: no nametags or
  // colours for those teams, no sidebar for those objectives. The ring replayed
  // only the adds younger than its 512 frames, and sent the newest change alone
  // when it had lost the add, so this trades the adds it would have carried for
  // a replay that cannot carry an operation without the record it mutates. A
  // record per team name and per objective name is the third answer, and #1030
  // argues the same shape for the player list.
  'player_info',
  'teams',
  'scoreboard_objective'
])

// Owned by each connection.
export const PLAY_PER_LEG = new Set([
  'keep_alive',
  'position',
  'ping',
  'bundle_delimiter'
])

// Cached and replayed to a later attach, never relayed live.
//
// `login` is one: a move that completes on that frame builds its replay from the cache, so
// the replay must carry it, and a client already in play reads a second login as a new
// session.
//
// #1135: `chunk_batch_start` is the other, for the rule #1096 wrote for the replay. A batch
// start is relayed only beside the `chunk_batch_finished` that closes it: the start is the
// client's "Loading terrain" screen, and only the finish leaves it.
//
// A replay holds the whole snapshot, so it can keep that rule, and
// `withholdUnclosedBatchStarts` (src/core/join-synth.js) is where it does. The live relay
// cannot. It writes each frame as it arrives, so a start is written before any finish could
// exist. The deployed backend never sends that finish at all (the note on the cache's
// `forceWarm`). A client that never enters the screen never waits. So the live stream states
// no start, and the terrain that follows loads as ordinary state.
//
// A finish that follows a withheld start is an orphan, and #1096's note already rules one
// harmless: a client with no screen open has nothing to close.
//
// What the client loses is batch pacing, which this backend does not use: the lane never
// closes a batch of its own (src/service/monoplayer.js, the warm-marker branch).
//
// The frame stays cached, so a batch the backend closed still replays with its start (#1096),
// and the cache's own warm fallback is untouched: this row says what a client is told, not
// when the cache stops waiting for a batch.
export const PLAY_CACHE_ONLY = new Set(['login', 'chunk_batch_start'])

// Everything else is ordinary state: cached and relayed. Kept explicit so the
// coverage test can prove the table is complete.
//
// `game_state_change` is ordinary state by name, which is this table's question.
// Whether a frame is a value the client keeps or an event it plays is a question
// about one field of one name, and `GAME_STATE_REASONS` in src/core/state-cache.js
// declares it per reason (#1218): a played reason is relayed and keeps no slot.
export const PLAY_ORDINARY = new Set([
  'abilities', 'acknowledge_player_digging', 'action_bar',
  'advancements', 'animation', 'attach_entity', 'block_action',
  'block_break_animation', 'block_change', 'camera',
  'chat_suggestions', 'chunk_batch_finished',
  'chunk_biomes', 'clear_titles', 'close_window', 'collect',
  'craft_progress_bar', 'craft_recipe_response', 'custom_payload',
  'custom_report_details', 'damage_event', 'death_combat_event',
  'debug_block_value', 'debug_chunk_value', 'debug_entity_value', 'debug_event',
  'debug_sample', 'declare_commands', 'declare_recipes', 'difficulty',
  'end_combat_event', 'enter_combat_event', 'entity_destroy', 'entity_effect',
  'entity_equipment', 'entity_head_rotation', 'entity_look', 'entity_metadata',
  'entity_move_look', 'entity_sound_effect', 'entity_status', 'entity_teleport',
  'entity_update_attributes', 'entity_velocity', 'experience', 'explosion',
  'face_player', 'game_rule_values', 'game_state_change',
  'game_test_highlight_pos', 'held_item_slot', 'hurt_animation',
  'initialize_world_border', 'low_disk_space_warning', 'map', 'map_chunk',
  'move_minecart', 'multi_block_change', 'open_book', 'open_horse_window',
  'open_sign_entity', 'open_window', 'player_remove',
  'player_rotation', 'playerlist_header', 'recipe_book_add',
  'recipe_book_remove', 'recipe_book_settings', 'rel_entity_move',
  'remove_entity_effect', 'reset_score', 'respawn',
  'scoreboard_display_objective', 'scoreboard_score',
  'select_advancement_tab', 'server_data', 'server_links', 'set_cooldown',
  'set_cursor_item', 'set_passengers', 'set_player_inventory',
  'set_projectile_power', 'set_slot', 'set_ticking_state',
  'set_title_subtitle', 'set_title_text', 'set_title_time',
  'simulation_distance', 'sound_effect', 'spawn_entity', 'spawn_position',
  'statistics', 'step_tick', 'stop_sound', 'sync_entity_position',
  'tab_complete', 'tags', 'test_instance_block_status',
  'tile_entity_data', 'trade_list', 'unload_chunk',
  'update_health', 'update_light', 'update_time', 'update_view_distance',
  'update_view_position', 'vehicle_move', 'window_items',
  'world_border_center', 'world_border_lerp_size', 'world_border_size',
  'world_border_warning_delay', 'world_border_warning_reach', 'world_event',
  'world_particles',
  // Legacy spellings still used by the spike fakes and older fixtures.
  // The wire protocol for 26.1/26.2 uses update_health, spawn_entity,
  // entity_destroy, entity_teleport, block_change, and boss_bar; these are the
  // same state under other names. One of those other names is not here:
  // `bossbar` is the fakes' spelling of the blocked `boss_bar`, so PLAY_BLOCK
  // carries it and no fake can replay the family the policy refuses.
  'block_update',
  'health',
  'add_entity',
  'remove_entities',
  'entity_position'
])

// Configuration-phase frames. Cookies, a disconnect, and a transfer are
// connection control: the puppet took the action, the front client must not. A
// configuration dialog and the code of conduct are `control` instead (see
// CONTROL_FRAMES): the human answers those.
export const CONFIG_BLOCK = new Set([
  'cookie_request',
  'disconnect',
  'store_cookie',
  'transfer'
])

export const CONFIG_PER_LEG = new Set(['keep_alive', 'ping'])

export const CONFIG_ORDINARY = new Set([
  'custom_payload',
  'custom_report_details',
  'feature_flags',
  'finish_configuration',
  'registry_data',
  'reset_chat',
  'select_known_packs',
  'server_links',
  'tags'
])

// Derived sets for the replay path. Names that may never be replayed, across
// both states; join-synth uses this defensively on every snapshot section.
export const NOT_REPLAYABLE = new Set([
  ...PLAY_BLOCK,
  ...PLAY_LIVE_ONLY,
  ...PLAY_PER_LEG,
  ...CONTROL_ANY,
  ...CONFIG_BLOCK,
  ...CONFIG_PER_LEG,
  'pong'
])

// A control dialog and a resource pack exist in both states, so the control
// frames are added to each table rather than repeated per state.
function buildTable (ordinary, cacheOnly, liveOnly, perLeg, block) {
  const table = new Map()
  for (const name of ordinary) table.set(name, DECISION.STATE)
  for (const name of cacheOnly) table.set(name, DECISION.CACHE_ONLY)
  for (const name of liveOnly) table.set(name, DECISION.LIVE_ONLY)
  for (const name of perLeg) table.set(name, DECISION.PER_LEG)
  for (const name of block) table.set(name, DECISION.BLOCK)
  for (const name of CONTROL_ANY) table.set(name, DECISION.CONTROL)
  return table
}

const TABLES = {
  play: buildTable(PLAY_ORDINARY, PLAY_CACHE_ONLY, PLAY_LIVE_ONLY, PLAY_PER_LEG, PLAY_BLOCK),
  configuration: buildTable(CONFIG_ORDINARY, [], [], CONFIG_PER_LEG, CONFIG_BLOCK)
}

const BLOCKED = Object.freeze({
  decision: DECISION.BLOCK, cache: false, relay: false, replay: false, unknown: false
})
const UNKNOWN = Object.freeze({
  decision: DECISION.BLOCK, cache: false, relay: false, replay: false, unknown: true
})

// state: 'play' | 'configuration'. Unknown states and unknown names fail
// closed (block) with `unknown: true` so the caller can log them.
export function clientboundPolicy (state, name) {
  const table = TABLES[state]
  if (!table) return UNKNOWN
  const decision = table.get(name)
  if (!decision) return UNKNOWN
  if (decision === DECISION.BLOCK) return BLOCKED
  return {
    decision,
    cache: decision === DECISION.STATE || decision === DECISION.CACHE_ONLY,
    relay: decision === DECISION.STATE || decision === DECISION.LIVE_ONLY || decision === DECISION.CONTROL,
    replay: decision === DECISION.STATE || decision === DECISION.CACHE_ONLY,
    unknown: false
  }
}

// The chat modes `loadConfig` accepts. The config validator and the front leg's
// own check both read this set, so the service that hands the leg a mode and the
// leg that refuses an unknown one cannot disagree about which modes exist (#97,
// #103).
export const CHAT_MODES = new Set(['full', 'commands', 'read-only', 'off'])

// The three chat frames, and whether a chat mode relays each one. The chat mode
// is session configuration rather than frame structure, so it is not a table
// entry; this is the one function that turns a mode into a yes or no, so the
// router and the front leg's backstop cannot disagree about it.
export const CHAT_FRAMES = new Set(['system_chat', 'profileless_chat', 'player_chat'])

export function chatRelayAllowed (name, mode) {
  if (!CHAT_FRAMES.has(name)) return true
  // `full` relays all three. `read-only` and `commands` relay the server's chat
  // but not the signed player chat, which only makes sense beside a human
  // speaking in open chat as the account (#19, #97). `off` relays none of them.
  // A mode this function does not know answers like `read-only`, which keeps
  // the signed frame off.
  if (mode === 'full') return true
  if (mode === 'off') return false
  return name !== 'player_chat'
}

// True when a clientbound frame may be written to the front at all. Used by
// the front leg as a last-write gate, independent of the core router. Pass the
// chat mode so that gate answers the way the router does.
//
// #1138: pass `fromReplay` when the write is part of a replay of the cache. A
// `cache_only` frame is never relayed live: the router caches it and returns. It is
// replayed to an attaching client, and both writes reach the leg's one raw funnel. The
// replay is the only write that carries one, so the marker is what separates them.
//
// The option is named for the write and not for the policy's `replay` flag, which is the
// table's answer about the frame rather than a statement about this write.
export function mayCrossToFront (state, name, { chat = null, fromReplay = false } = {}) {
  const policy = clientboundPolicy(state, name)
  if (policy.decision === DECISION.BLOCK) return false
  // `login` and `chunk_batch_start`: cached for a replay, never relayed (#1135). Only the
  // play table holds a `cache_only` row, so this needs no state of its own.
  if (policy.decision === DECISION.CACHE_ONLY && !fromReplay) return false
  if (chat === null || state !== 'play') return true
  return chatRelayAllowed(name, chat)
}
