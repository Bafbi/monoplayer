// #1030: the `player_info` adds a landing client needs.
//
// A vanilla client refuses a `spawn_entity` whose entity is a player until it holds that
// player's `player_info` entry. The server logs what the client does with it — "Server
// attempted to add player prior to sending player info", then "Skipping Entity with id
// entity.minecraft.player" — and the body never reaches the world. Ten of them on the live
// lane, which is a spectator standing in a world with no players in it.
//
// The state cache replays the spawn from its entity domain and may not replay the entry.
// #1027 took `player_info` out of the cache and out of the replay, and it was right to:
// the frame is keyed by player uuid with an ADD_PLAYER and seven UPDATE_* actions, so a
// recency bound replayed an UPDATE whose ADD it had dropped, and a client that reads one
// ignores it and then skips the body. One frame also lists several players, so a keyed
// replay would have to split frames, and this tree relays bytes rather than rebuilding
// frames.
//
// So the entry arrives from here, the third holder outside the cache beside the resources a
// connection holds (`pending-resource-pack.js`) and the dialog it was asked
// (pending-dialog.js). It is the one of the three whose frames a replay sends, and
// docs/adr/hold-the-player-entry-outside-the-state-cache.md is that decision.
//
// What it holds is the ADD the backend sent, and only the ADD: an update is live-only and is
// never replayed, from this holder or from the cache. An add before its update is the
// opposite order to the crash.
//
// The frame is held as the backend sent it, buffer included. One frame can announce several
// players, and this holder neither splits it nor rebuilds one: the action flags travel with
// the bytes, so an ADD_PLAYER that was also an UPDATE_LISTED still adds the tab list line
// the backend gave it, and a player's name and skin come from the frame that stated them.
//
// Bounded, one frame per uuid. A later add for a player the holder already has replaces the
// earlier frame, because a player is announced once per join and the newest statement is the
// one the backend stands behind. A frame whose every player was replaced or removed is
// dropped, so a session that re-announces its tab list does not stack.
//
// Pure: no timers, no sockets, no cache. The router feeds it and the replay reads it, and
// neither is copied here.

// The section a replay reads these adds from, and the reader that says which players a
// frame names. `join-synth.js` is the replay, so both are spelled there once and imported:
// a holder that spelled either a second time could drift from the stream it feeds.
import { PLAYER_ENTRY_SECTION, playerUuids } from './join-synth.js'

// The state a `player_info` frame belongs to. The frame is play-state only: a
// configuration round has no player list, and a frame from one would be a frame the client
// reads through another state's packet table.
const STATES = new Set(['play'])

export function createPendingPlayerInfo (overrides = {}) {
  const opts = {
    // The players one session may hold. A backend's tab list is in the tens; 1024 is a world
    // far larger than any the replay's own entity bound can draw a body for, so the bound costs
    // a real session nothing. It exists so a session cannot grow here forever. Eviction is by
    // frame, so one player over the bound takes the players that frame announced with it: a
    // frame is not split.
    maxPlayers: 1024,
    ...overrides
  }

  let held = [] // [{ name, buffer, data, keys }], in capture order

  // The uuids the holder holds, which is what the bound counts.
  function heldCount () {
    let count = 0
    for (const entry of held) count += entry.keys.length
    return count
  }

  // A player the backend removed has no entry, so an add for them would announce a body
  // the backend took away.
  function removeKeys (keys) {
    if (keys.length === 0) return 0
    const before = heldCount()
    const gone = new Set(keys)
    const next = []
    for (const entry of held) {
      const kept = entry.keys.filter(key => !gone.has(key))
      if (kept.length === entry.keys.length) next.push(entry)
      else if (kept.length > 0) next.push({ ...entry, keys: kept })
    }
    held = next
    return before - heldCount()
  }

  // One backend frame. An add is held; a removal drops what it names; an update is live-only
  // and this holder keeps nothing of it (#1027).
  function record ({ state = 'play', name = 'player_info', buffer, data = {} } = {}) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('pending player info requires a frame name')
    }
    if (!Buffer.isBuffer(buffer)) {
      throw new TypeError('pending player info requires the frame buffer')
    }
    if (!STATES.has(state)) {
      throw new TypeError(`pending player info state must be play, got ${JSON.stringify(state)}`)
    }
    const action = data?.action ?? {}
    if (action.remove_player === true) {
      return { added: 0, dropped: removeKeys(playerUuids(data)), held: heldCount() }
    }
    if (action.add_player !== true) return { added: 0, dropped: 0, held: heldCount() }

    const keys = playerUuids(data)
    if (keys.length === 0) return { added: 0, dropped: 0, held: heldCount() }
    // One player, one frame: the newest statement replaces the earlier one.
    const dropped = removeKeys(keys)
    held = [...held, { name, buffer, data, keys }]
    // Oldest first, so a session that outgrows the bound loses the players it announced
    // longest ago and keeps the ones it is still announcing.
    while (heldCount() > opts.maxPlayers && held.length > 1) held = held.slice(1)
    return { added: 1, dropped, held: heldCount() }
  }

  // The state a replay is built from: the cache's own snapshot with the held adds beside it,
  // on the section join-synth reads. One shape, so no call site builds a second one and the
  // replay and the attach record read one value.
  function forReplay (snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('pending player info forReplay requires a snapshot')
    }
    return { ...snapshot, [PLAYER_ENTRY_SECTION]: [...held] }
  }

  // The held frames, in capture order. The entries are the holder's own, so a replay and a
  // count of it name the same frames.
  function list () {
    return [...held]
  }

  function clear () {
    const dropped = heldCount()
    held = []
    return { dropped }
  }

  return {
    record,
    forReplay,
    list,
    clear,
    get size () { return heldCount() },
    get held () { return held.length > 0 },
    // A report of what is held, in the form the holder keys by: the uuid without hyphens and
    // in lower case, which is how two spellings of one player stay one player.
    peek: () => held.map(entry => ({ name: entry.name, uuids: [...entry.keys] }))
  }
}
