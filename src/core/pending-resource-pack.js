// #98: the resource packs the puppet's connection holds.
//
// The server sends `add_resource_pack` once per connection and withdraws it
// with `remove_resource_pack`. The puppet's own accept closes the round, so
// nothing re-sends the pack, and the copy that reaches a later client is the
// only copy. The clientbound policy therefore keeps a pack out of the state
// cache: a play-state pack would land in the 512-entry generic ring and be
// evicted in about 90 s of live traffic, which is a reattach with no pack.
//
// This module is that copy. One entry per pack UUID, in send order, holding
// the frame verbatim and whether the server has been told an answer for it.
//
// Bounded, in entries (#1123). "One entry per UUID" bounds nothing by itself: the UUID is the
// server's to choose, so a backend that pushes its pack again under a new one appends, and a
// frame held for the life of a session is a cost this lane took on by trusting the server to be
// polite. `maxPacks` is the bound, counted in entries, and it is the shape
// `pending-player-info` already uses: one count, oldest first. What it does not cap is bytes.
// A frame is held verbatim and nothing upstream bounds its size on this lane, so the byte
// ceiling is `maxPacks` frames of whatever the backend sends.
//
// Every evicted or refused entry is named in `add`'s answer, not only counted, because a
// dropped pack and a pack the server never sent look the same to a client that was offered
// neither.
//
// Nothing here writes a frame: the router relays, resends, and answers, so the
// counters and the writes stay in one place.
//
// A pack is not a question with one answer. It stays in effect until the server
// removes it, so an answer marks the entry answered and leaves it held: a client
// that attaches later still needs the pack, whether or not an earlier client
// answered for it.
//
// Pure: no timers, no sockets.

const STATES = new Set(['play', 'configuration'])

// The results that end a pack round: successfully loaded (0), declined (1),
// failed download (2), invalid URL (5), failed reload (6), discarded (7). A
// client sends accepted (3) or downloaded (4) on the way there, and a session
// that stops at either has left the server mid-round: the client never said the
// pack is in place, so the answer a detach sends is still owed.
export const TERMINAL_RESULTS = new Set([0, 1, 2, 5, 6, 7])

// The pack a frame speaks about. A leg that decodes neither field leaves the
// entry unkeyed, so it is never replaced: only a withdrawal with no uuid, `clear`,
// or the bound drops it.
function packId (data) {
  const id = data?.uuid ?? data?.id ?? null
  return id === null || id === undefined ? null : String(id)
}

// The packs one session may hold. A backend pushes one, or a small handful, so this is set for
// the frame rather than for a realistic count: `mise run heap -- pack` measures a held pack at
// one copy of its bytes, and eight of the largest frame this repo has measured is about 54 MB,
// which this service's 1 GiB limit survives beside the cache. A bound that bites a working
// lane is a bound set too low, and a lane holding eight packs has a server repeating itself.
export const DEFAULT_MAX_PACKS = 8

export function createPendingResourcePacks ({ maxPacks = DEFAULT_MAX_PACKS } = {}) {
  // A bound of zero holds nothing, and a bound that is not a count is a typo: both are refused
  // where they are read, as `preauth-window` refuses a cap of zero.
  if (!Number.isInteger(maxPacks) || maxPacks < 1) {
    throw new TypeError('pending resource packs maxPacks must be a positive integer, got ' + JSON.stringify(maxPacks))
  }
  let held = [] // [{ state, name, buffer, data, uuid, answered }]

  function add ({ state, name = 'add_resource_pack', buffer, data = {} } = {}) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('pending resource pack requires a frame name')
    }
    if (!Buffer.isBuffer(buffer)) {
      throw new TypeError('pending resource pack requires the frame buffer')
    }
    if (!STATES.has(state)) {
      throw new TypeError(`pending resource pack state must be play or configuration, got ${JSON.stringify(state)}`)
    }
    const uuid = packId(data)
    const entry = { state, name, buffer, data, uuid, answered: false, lastResult: null }
    const at = uuid === null ? -1 : held.findIndex(item => item.uuid === uuid)
    if (at >= 0) {
      // A re-sent pack takes the newest place, which is `pending-player-info`'s rule for the
      // same case: the newest statement is the one the backend stands behind, so under a bound
      // it is the last entry dropped rather than the first.
      held = [...held.filter((item, index) => index !== at), entry]
      return { replaced: true, uuid, evicted: [], kept: true }
    }
    // The bound, in the order this ticket settles: the pack the server is not owed an answer
    // for, held longest, is the one that goes. An entry still owed an answer is what a detach
    // answers for, so dropping one would leave a pack the server hears nothing about, which can
    // end a session. When every held pack is still owed one, this frame is not held at all:
    // the client that is attached takes it live, and the copy for a later client is what the
    // bound costs.
    const evicted = []
    let next = held
    while (next.length >= maxPacks) {
      const answeredAt = next.findIndex(item => item.answered === true)
      if (answeredAt < 0) return { replaced: false, uuid, evicted, kept: false }
      const gone = next[answeredAt]
      next = [...next.slice(0, answeredAt), ...next.slice(answeredAt + 1)]
      evicted.push({ uuid: gone.uuid, state: gone.state, answered: gone.answered })
    }
    held = [...next, entry]
    return { replaced: false, uuid, evicted, kept: true }
  }

  // The server withdrew a pack. The field is optional on the wire, and an
  // absent UUID means "every pack this connection pushed": the client is told to
  // withdraw them all, so the holder must not keep one of them.
  function remove ({ uuid = null } = {}) {
    const id = uuid === null || uuid === undefined ? null : String(uuid)
    const before = held.length
    held = id === null ? [] : held.filter(entry => entry.uuid !== id)
    return { dropped: before - held.length, all: id === null }
  }

  // The server has been told a result for this pack. Only a terminal one ends
  // the round: accepted and downloaded are the middle of it, so a client that
  // leaves there still owes the server an answer.
  function answered ({ uuid = null, result = null } = {}) {
    const id = uuid === null || uuid === undefined ? null : String(uuid)
    if (id === null) return { answered: false }
    const terminal = TERMINAL_RESULTS.has(Number(result))
    let found = false
    held = held.map(entry => {
      if (entry.uuid !== id) return entry
      found = true
      return { ...entry, answered: terminal, lastResult: result }
    })
    return { answered: found, terminal }
  }

  // The frames a client that just arrived in `state` still needs, in send order.
  function list (state) {
    return held.filter(entry => entry.state === state)
  }

  // Packs the server has heard nothing about, in send order.
  function unanswered (state = null) {
    return held.filter(entry => entry.answered === false && (state === null || entry.state === state))
  }

  function clear () {
    const dropped = held.length
    held = []
    return { dropped }
  }

  return {
    add,
    remove,
    answered,
    list,
    unanswered,
    clear,
    get size () { return held.length },
    get held () { return held.length > 0 },
    peek: () => held.map(entry => ({
      state: entry.state,
      name: entry.name,
      uuid: entry.uuid,
      answered: entry.answered,
      lastResult: entry.lastResult
    }))
  }
}
