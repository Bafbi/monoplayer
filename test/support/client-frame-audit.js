// #1201: the client's own warnings, written down once and walked over the frames one
// channel actually received.
//
// A vanilla client logs a line for every frame it receives and cannot use:
//
//   Ignoring chunk since it's not in the view range: -10, -122
//   Received packet for unknown scoreboard objective: TAB-BelowName
//   Received packet for unknown team funpets_nocol: team action: REMOVE
//   Ignoring player info update for unknown player … ([UPDATE_LATENCY])
//   Server attempted to add player prior to sending player info (Player id 95241f57-…)
//
// Every one of those lines is a rule about a frame, and every bug in the stuck-screen
// family was a frame that provoked one (#1040, #1096, #1130, #1135). The gate could not
// read them, so its oracle was this repo's belief about the client. This module is that
// belief written down once (FRAME_RULES), walked once (auditClientFrames) and answered
// once: one finding per broken rule, naming the frame and the rule.
//
// WHERE THE TABLE COMES FROM. CLIENT_OBSERVATION is the record: the client, the version
// whose log named these lines, and the date the owner collected them (#1201). The table is
// an observation and not a derivation, so the version is part of it and a client update
// that renames a frame or changes a rule is what makes it wrong. That is why every rule
// names the line it answers (CLIENT_WARNINGS), and why test/ladder/client-frame-audit.test.js
// holds the two together: a rule with no line, or a line no rule cites, fails there.
//
// ONE RULE IS DERIVED, and it is the one the issue asked for (#1203): a field whose value the
// client's own table has no entry for. The data states that table — a `mapper` field carries its
// mappings, and a decode of a value outside them answers the raw number — so the rule reads the
// protocol tree that decoded the stream instead of a second copy of it. Every other rule here is
// an observation of what the client does with a frame it has.
//
// WHICH FRAME A LINE IS THE LINE OF. The objective line names the objective, so a frame that
// names one answers it: a score, a reset, and the objective's own change and remove. The team
// line carries the action, so a `teams` frame answers it. A line and a rule are held together
// by the cases, and a frame family with no line in the observation has no rule here: that is
// why the sound-event line above has none.
//
// WHAT A FAILURE SAYS. The rule's id, the index and name of the frame, the record or the
// coordinate the frame names, and the client's own evidence. Not "audit failed". The answer
// carries the reason rather than a boolean, the way `bodyFrameWithheld` does
// (src/legs/live-front.js): a count says a frame was refused, and only the reason says why.
//
// A STREAM WITH NO FRAMES IS NOT A GREEN. A channel that received nothing is a fact about
// the run, and an audit over nothing proves nothing, so an empty list answers a finding
// instead of an empty pass.
//
// THE INPUT IS THE WHOLE STREAM, from the channel's first play frame. Three rules are about
// a record and the frame that names it, so a list that starts after the creation reports
// the creation as missing. The caller passes what the client received, in the order it
// received it: `{ name, data }`, where `data` is the decoded packet's params.
//
// WHAT THIS CANNOT SEE: what a client draws. A skin, a puppet's render, whether a person
// sees another player at all. Those stay the two-client witness (#634). It cannot see a
// rule the client keeps to itself either: an unknown sound event is resolved against the
// client's own registry and not against any record this stream created, so the
// "Unable to play unknown soundEvent" line in the observation has no rule here. And one rule
// below is half an observation: the table holds no line for a chunk unload the client cannot
// place, so that frame is reported on the stream contradicting itself, and the entry that says
// so is in CLIENT_WARNINGS beside the lines a client does print.
//
// IT SHARES THE ARITHMETIC AND NOT THE DECISION. Whether a leg should withhold a frame is
// `bodyFrameWithheld`'s question (src/legs/live-front.js), answered before a socket; this is
// the client's side of the same fact, asked of the frames that did reach one. The two share
// `viewSquareHolds` and the square's own statements (src/core/frame-header.js), so they cannot
// disagree about where a chunk is, and neither repeats the other's judgement.
//
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs on its
// own. test/ladder/client-frame-audit.test.js cases each rule and
// test/legs/spectator-frames.test.js runs the audit over a landed channel's real frames.
import minecraftData from 'minecraft-data'

import { viewSquareHolds } from '../../src/core/client-settings.js'
import { SPAWN_FRAMES, VIEW_CENTRE_FRAME, VIEW_RADIUS_FRAME, playerUuids } from '../../src/core/join-synth.js'
import { playerEntityTypeFor } from '../../src/core/virtual-players.js'

// The client this table is an observation of, with the date it was read. A page cannot
// drift from this because the page names it and the cases read it.
export const CLIENT_OBSERVATION = Object.freeze({
  client: 'vanilla',
  version: '26.2',
  date: '2026-12-09',
  source: "the owner's own log, collected for #1201"
})

// The client's own words, one entry per rule. `log` is a line a client writes; `screen` is a
// state it will not leave and writes nothing about; `unstated` is a rule the observation holds
// no line for at all, and saying so is the point of the entry.
export const CLIENT_WARNINGS = Object.freeze({
  viewRange: { kind: 'log', line: "Ignoring chunk since it's not in the view range" },
  objective: { kind: 'log', line: 'Received packet for unknown scoreboard objective' },
  team: { kind: 'log', line: 'Received packet for unknown team' },
  playerEntry: { kind: 'log', line: 'Ignoring player info update for unknown player' },
  playerBody: { kind: 'log', line: 'Server attempted to add player prior to sending player info' },
  skippingEntity: { kind: 'log', line: 'Skipping Entity with id' },
  loadingTerrain: { kind: 'screen', line: 'Loading terrain' },
  // The one rule half the observation holds no line for: a chunk unload the client cannot place
  // provoked nothing in the log this table was read from, and nothing here claims what the client
  // does with it. What makes it a rule is the stream contradicting itself.
  unstated: { kind: 'unstated', line: 'an unload for a chunk the stream never sent' },
  // #1203: the one entry here that is not a log line. A field value the client's table has no
  // entry for is not ignored: the client rejects the frame and ends the connection, so its own
  // words are an exception and not a log line. The report in #1203 is where it was observed.
  valueDomain: { kind: 'exception', line: 'java.lang.IllegalArgumentException: No enum constant' }
})

// The frames that name an entity and create none. Read from the frame table rather than
// from this repo's own sets, because the sets it keeps answer other questions:
// `ENTITY_GENERIC_FRAMES` (join-synth) is a replay-order list, and `SPAWN_FRAMES` is the
// creation. A frame added to the family lands here by hand, and its case is the one that
// says so.
const ENTITY_REFERENCE_FRAMES = Object.freeze([
  'animation', 'attach_entity', 'entity_destroy', 'entity_head_rotation', 'entity_look',
  'entity_metadata', 'entity_move_look', 'entity_teleport', 'entity_velocity', 'rel_entity_move',
  'set_passengers'
])

// The two fields of `scoreboard_score`, in the order the wire writes them: the holder, then
// the objective. `node tools/protocol.mjs frame 26.1 play toClient scoreboard_score` prints
// them, and `reset_score` writes the same pair as `entity_name` then `objective_name`, so the
// second field is the objective in both frames. A data version that renamed either one fails
// the cases below rather than reading a frame silently wrongly.
const SCORE_OBJECTIVE_FIELD = 'scoreName'

// What a frame says it does, in one vocabulary. The objective's `action` is a raw i8 today and
// the team's `mode` is the same decision as a mapped string, so one reader takes both spellings
// and the table below compares against one set of words.
const OBJECTIVE_MODES = Object.freeze({ 0: 'add', 1: 'remove', 2: 'change' })
const modeOf = value => (typeof value === 'string' ? value : OBJECTIVE_MODES[value] ?? null)

const chunkKey = (x, z) => x + ',' + z

// The chunk a frame names, from the field spelling that frame uses: `map_chunk` writes `x` and
// `z`, and `update_light` and `unload_chunk` write `chunkX` and `chunkZ`. Null when the frame
// carries no readable pair, so a caller that cannot place a frame decides nothing about it.
function chunkOf (data = {}) {
  const x = Number.isInteger(data.x) ? data.x : data.chunkX
  const z = Number.isInteger(data.z) ? data.z : data.chunkZ
  return Number.isInteger(x) && Number.isInteger(z) ? { x, z } : null
}

// One player uuid, through the normalizer the replay and the holder already share: a player
// spelled with hyphens and without, in either case, is one player (#1030).
const playerKey = value => playerUuids({ data: [{ uuid: value }] })[0] ?? null

// #1203: the value domains one version's play tree states, read once per version.
//
// Two kinds of field select on a value, and the data states a domain for one of them.
//
//   A `mapper` field's domain is its `mappings`, and it is exact: a decode of a key answers the
//   name, and a value outside the keys is answered as the raw number the client has no constant
//   for. That is `difficulty: 9`: the name is legal, the frame parses whole, the wire checker
//   passes, and the client throws "No enum constant" and disconnects (#1203).
//
//   A `switch` field's arms are NOT its domain. The arms are the values that carry fields, and a
//   value that carries none is absent from all of them: `boss_bar` action 1 is REMOVE — legal, it
//   reads nothing — and action 9 reads nothing either, so the two decode to the same object. A
//   rule holding the discriminant to the arms would red a frame a vanilla client accepts, which is
//   worse than no rule, and a table of the legal no-payload values is the drift a protocol change
//   makes wrong. The switches are read and counted so this answer can say how many frames that
//   leaves, and no rule reads them.
//
// WHAT THIS CANNOT SEE, said here rather than pretended:
//   - a `switch` discriminant, for the reason above;
//   - a field whose domain the data states as bytes: `map.data`, `hide_message.signature` and
//     `player_chat.signature` are buffers, and the data gives their length and not what the
//     client will accept in one;
//   - a value the client rejects for a reason no table carries: a resource location naming a
//     sound, block or particle its own registry lacks, or a mapper whose data lags the client;
//   - a selector nested inside an array element or a named container type — `map_chunk`'s
//     `heightmaps[].type` is one. This walks a frame's own top-level fields.
//
// The tree is the one that decoded the stream, resolved through `minecraft-data` at the version
// the channel received, and never a second copy of it.
const DOMAINS = new Map()
const UNPLACED = new Map()

export function valueDomainsFor (version) {
  const cached = DOMAINS.get(version)
  if (cached !== undefined) return cached
  const data = minecraftData(version)
  if (data === null || data === undefined) {
    throw new Error('no protocol data answers ' + version + ', and the audit reads the tree that decoded the stream: run mise run install')
  }
  const types = data.protocol.play.toClient.types
  const common = data.protocol.types ?? {}
  const domains = new Map()
  const unplaced = []
  for (const name of Object.values(types.packet[1][0].type[1].mappings)) {
    const fields = layoutOf(types, common, name)
    if (fields === null) {
      unplaced.push(name)
      continue
    }
    const mappers = []
    const switches = []
    for (const field of fields) {
      if (!Array.isArray(field?.type)) continue
      const [kind, spec] = field.type
      if (kind === 'mapper' && typeof field.name === 'string') {
        mappers.push({
          field: field.name,
          // The names a decode answers, and the keys a fixture may state. Both are the same
          // value to a client, so a stream is in the domain whichever spelling it carries.
          values: Object.values(spec.mappings),
          keys: Object.keys(spec.mappings)
        })
        continue
      }
      if (kind === 'switch' && spec !== null && typeof spec === 'object') {
        switches.push({ field: field.name ?? null, compareTo: spec.compareTo ?? null, arms: Object.keys(spec.fields ?? {}) })
      }
    }
    if (mappers.length > 0 || switches.length > 0) domains.set(name, { mappers, switches })
  }
  DOMAINS.set(version, domains)
  UNPLACED.set(version, unplaced)
  return domains
}

// The frames a version's tree gives no readable layout to. One of them is expected —
// `bundle_delimiter` is a void frame and has no fields — and the case holds this list to that, so
// a frame whose layout moved to a spelling this reader does not resolve shows up there instead of
// leaving a silent hole (#1203).
export function unplacedFramesFor (version) {
  valueDomainsFor(version)
  return UNPLACED.get(version) ?? []
}

// One frame's field list, from the tree that decoded the stream. A play frame keeps its layout
// under three spellings, and a reader that knew one of them would carry no rule for a frame and
// say nothing about it: `packet_<name>` for the frames a state owns, `packet_common_<name>` for
// the ones both states share (they live in the protocol's own `types` and not the state's, which
// is the hole #1203 warns about), and a name that is an alias for another type
// (`spawn_position` is `RespawnData`). `tools/protocol.mjs` resolves the same three.
function layoutOf (types, common, name) {
  let layout = types['packet_' + name] ?? types['packet_common_' + name] ??
    common['packet_common_' + name] ?? types[name] ?? common[name]
  const seen = new Set()
  while (typeof layout === 'string' && !seen.has(layout)) {
    seen.add(layout)
    layout = types[layout] ?? common[layout]
  }
  return Array.isArray(layout) && layout[0] === 'container' ? layout[1] : null
}

// A domain as a clause a failure can end with. A mapper with more names than this shows the first
// few and the count, because a particle table is 117 lines nobody reads in a failure.
const DOMAIN_LIST_LIMIT = 8
function domainList (values) {
  const shown = values.slice(0, DOMAIN_LIST_LIMIT).map(value => String(value)).join(', ')
  return values.length > DOMAIN_LIST_LIMIT ? shown + ', … (' + values.length + ' values)' : shown
}

// One rule per thing a client refuses. Each row says which warning it answers, which frames
// it is about, what those frames create for it (`record`), what it requires of them
// (`check`) and what is only answerable once the stream has ended (`atEnd`).
//
// A frame is checked against the stream as it was before the frame, so a creation does not
// satisfy its own requirement and a removal is looked for before the record goes. That is
// why the walk runs every `check` and then every `record`, and why the create arms of
// `check` answer null.
//
// The rows are disjoint where they must be: the score half of "no unload, score or entity
// frame for something the stream never created" is `operation-without-record`'s, because a
// score names an objective and not an entity, and two rules must not both fire on one frame.
export const FRAME_RULES = Object.freeze([
  {
    id: 'operation-without-record',
    what: 'a scoreboard or team operation whose record the stream never created',
    warns: ['objective', 'team'],
    frames: ['scoreboard_objective', 'scoreboard_score', 'reset_score', 'teams'],
    check (stream, frame) {
      const data = frame.data ?? {}
      if (frame.name === 'scoreboard_objective') {
        const operation = modeOf(data.action)
        if (operation === 'add') return null
        if (stream.objectives.has(data.name)) return null
        return { problem: 'objective ' + JSON.stringify(data.name) + ' was never created, and the frame is ' + String(operation), warning: 'objective' }
      }
      if (frame.name === 'teams') {
        const operation = modeOf(data.mode)
        if (operation === 'add') return null
        if (stream.teams.has(data.team)) return null
        return { problem: 'team ' + JSON.stringify(data.team) + ' was never created, and the frame is ' + String(operation), warning: 'team' }
      }
      if (frame.name === 'scoreboard_score') {
        const objective = data[SCORE_OBJECTIVE_FIELD]
        if (stream.objectives.has(objective)) return null
        return { problem: 'score for objective ' + JSON.stringify(objective) + ' was never created', warning: 'objective' }
      }
      if (frame.name === 'reset_score') {
        // A reset with no objective name clears every score, which names no record.
        const objective = data.objective_name
        if (objective === null || objective === undefined) return null
        if (stream.objectives.has(objective)) return null
        return { problem: 'reset for objective ' + JSON.stringify(objective) + ' was never created', warning: 'objective' }
      }
      return null
    },
    record (stream, frame) {
      const data = frame.data ?? {}
      if (frame.name === 'scoreboard_objective') {
        const operation = modeOf(data.action)
        if (operation === 'add') stream.objectives.add(data.name)
        else if (operation === 'remove') stream.objectives.delete(data.name)
        return
      }
      if (frame.name === 'teams') {
        const operation = modeOf(data.mode)
        if (operation === 'add') stream.teams.add(data.team)
        else if (operation === 'remove') stream.teams.delete(data.team)
      }
    }
  },
  {
    id: 'chunk-outside-square',
    what: 'a chunk frame outside the square the channel was told to keep',
    warns: ['viewRange'],
    // The frames that state the square are the ones src/core/frame-header.js reads: the play
    // login's view distance, the radius frame and the centre frame. A client keeps one square
    // and a part it was never told is not a square, so a chunk that arrives before any
    // statement is judged by nothing.
    frames: ['login', VIEW_CENTRE_FRAME, VIEW_RADIUS_FRAME, 'map_chunk', 'update_light'],
    check (stream, frame) {
      if (frame.name !== 'map_chunk' && frame.name !== 'update_light') return null
      const square = stream.square
      if (square.x === null || square.z === null || square.radius === null) return null
      const chunk = chunkOf(frame.data)
      if (chunk === null) return null
      if (viewSquareHolds(square, chunk.x, chunk.z)) return null
      return {
        problem: 'chunk ' + chunkKey(chunk.x, chunk.z) + ' is outside the square the stream told (centre ' +
          chunkKey(square.x, square.z) + ', radius ' + square.radius + ')',
        warning: 'viewRange'
      }
    },
    record (stream, frame) {
      const data = frame.data ?? {}
      if (frame.name === 'login' || frame.name === VIEW_RADIUS_FRAME) {
        if (Number.isInteger(data.viewDistance)) stream.square.radius = data.viewDistance
        return
      }
      if (frame.name === VIEW_CENTRE_FRAME) {
        if (Number.isInteger(data.chunkX)) stream.square.x = data.chunkX
        if (Number.isInteger(data.chunkZ)) stream.square.z = data.chunkZ
      }
    }
  },
  {
    id: 'batch-without-close',
    what: 'a chunk batch the stream opened and never closed',
    warns: ['loadingTerrain'],
    // A client shows "Loading terrain" from chunk_batch_start until chunk_batch_finished, and
    // the backend this proxy serves never sends the finish (#1096, #1135). The replay
    // withholds a start no later finish closes and the live relay withholds it too, so this
    // rule is what says either decision stopped holding.
    frames: ['chunk_batch_start', 'chunk_batch_finished'],
    record (stream, frame, index) {
      // A finish closes every start before it: the screen is one, however many batches opened
      // behind it.
      if (frame.name === 'chunk_batch_start') stream.openBatches.push(index)
      else if (frame.name === 'chunk_batch_finished') stream.openBatches.length = 0
    },
    atEnd (stream) {
      return stream.openBatches.map(index => ({
        index,
        problem: 'no chunk_batch_finished closes this start, and the client waits on the screen it opens',
        warning: 'loadingTerrain'
      }))
    }
  },
  {
    id: 'player-info-pairing',
    what: 'a tab-list entry with no player body, or a player body with no tab-list entry',
    warns: ['playerEntry', 'playerBody'],
    frames: ['player_info', 'player_remove', ...SPAWN_FRAMES],
    check (stream, frame, { version }) {
      const data = frame.data ?? {}
      if (frame.name === 'player_info') {
        // The action is per frame, so every entry in it either adds, removes or updates. A
        // frame that updates a player the tab list does not hold is the line this rule is
        // about; an add or a removal states a list rather than requiring one.
        const action = data.action ?? {}
        if (action.add_player === true || action.remove_player === true) return null
        const unknown = playerUuids(data).filter(uuid => !stream.players.has(uuid))
        if (unknown.length === 0) return null
        return { problem: 'update for ' + unknown.join(', ') + ' with no add_player entry before it', warning: 'playerEntry' }
      }
      if (SPAWN_FRAMES.has(frame.name) && data.type === playerEntityTypeFor(version)) {
        const uuid = playerKey(data.objectUUID)
        if (uuid === null || stream.players.has(uuid)) return null
        return { problem: 'a player body ' + uuid + ' with no player_info entry before it', warning: 'playerBody' }
      }
      return null
    },
    record (stream, frame) {
      const data = frame.data ?? {}
      if (frame.name === 'player_info') {
        const action = data.action ?? {}
        const keys = playerUuids(data)
        if (action.add_player === true) for (const key of keys) stream.players.add(key)
        else if (action.remove_player === true) for (const key of keys) stream.players.delete(key)
        return
      }
      if (frame.name === 'player_remove') {
        const keys = playerUuids({ data: (Array.isArray(data.players) ? data.players : []).map(uuid => ({ uuid })) })
        for (const key of keys) stream.players.delete(key)
      }
    }
  },
  {
    id: 'value-out-of-domain',
    what: "a field whose value the protocol data gives no entry for",
    warns: ['valueDomain'],
    // The frames are the tree's, not this file's: `asks` answers for a name at the version that
    // decoded the stream (see `valueDomainsFor`). A list here would be the second copy of the
    // protocol table that #1203 says not to keep.
    frames: null,
    asks: (name, version) => valueDomainsFor(version).has(name),
    check (stream, frame, { version }) {
      const domains = valueDomainsFor(version).get(frame.name)
      if (domains === undefined) return null
      const data = frame.data ?? {}
      for (const entry of domains.mappers) {
        const value = data[entry.field]
        // A field the frame did not carry is not a field with a bad value: an optional field and
        // a switch arm the frame selected nothing for are both absent from the decoded params.
        if (value === undefined || value === null) continue
        if (entry.values.includes(value)) continue
        if (entry.keys.includes(String(value))) continue
        return {
          problem: 'the field ' + entry.field + ' carries ' + JSON.stringify(value) + ', and the ' +
            version + ' protocol data gives it no entry (its domain is ' + domainList(entry.values) + ')',
          warning: 'valueDomain'
        }
      }
      return null
    }
  },
  {
    id: 'reference-before-creation',
    what: 'an unload or an entity frame for something the stream never created',
    warns: ['skippingEntity', 'unstated'],
    frames: ['login', 'map_chunk', 'unload_chunk', ...SPAWN_FRAMES, ...ENTITY_REFERENCE_FRAMES],
    check (stream, frame) {
      const data = frame.data ?? {}
      // A creation names no record to look for: the login is the client's own entity and a
      // spawn is the body the frames after it name.
      if (frame.name === 'login' || SPAWN_FRAMES.has(frame.name)) return null
      if (frame.name === 'unload_chunk') {
        const chunk = chunkOf(data)
        if (chunk === null) return null
        if (stream.chunks.has(chunkKey(chunk.x, chunk.z))) return null
        return { problem: 'unload of chunk ' + chunkKey(chunk.x, chunk.z) + ' which the stream never sent', warning: 'unstated' }
      }
      const ids = frame.name === 'entity_destroy'
        ? (Array.isArray(data.entityIds) ? data.entityIds : [])
        : frame.name === 'set_passengers'
          ? [data.entityId, ...(Array.isArray(data.passengers) ? data.passengers : [])]
          : [data.entityId]
      const unknown = ids.map(id => (id === null || id === undefined ? null : String(id)))
        .filter(id => id !== null && !stream.entities.has(id))
      if (unknown.length === 0) return null
      return { problem: 'entity ' + unknown.join(', ') + ' was never created by the stream', warning: 'skippingEntity' }
    },
    record (stream, frame) {
      const data = frame.data ?? {}
      if (frame.name === 'login' || SPAWN_FRAMES.has(frame.name)) {
        if (data.entityId !== null && data.entityId !== undefined) stream.entities.add(String(data.entityId))
        return
      }
      if (frame.name === 'map_chunk') {
        const chunk = chunkOf(data)
        if (chunk !== null) stream.chunks.add(chunkKey(chunk.x, chunk.z))
      }
    }
  }
])

// The records one channel's stream creates, before any rule reads them.
function newStream () {
  return {
    square: { x: null, z: null, radius: null },
    objectives: new Set(),
    teams: new Set(),
    chunks: new Set(),
    entities: new Set(),
    players: new Set(),
    openBatches: []
  }
}

// The client's own evidence, as a clause a failure can end with. A rule the observation holds no
// line for says that, rather than borrowing another rule's line.
function evidence (id) {
  const { kind, line } = CLIENT_WARNINGS[id]
  if (kind === 'log') return 'the client logs "' + line + '"'
  if (kind === 'screen') return 'the client will not leave the "' + line + '" screen'
  if (kind === 'exception') return 'the client throws "' + line + '" and disconnects'
  return 'the observation holds no client line for this one (' + line + '), and nothing here claims what the client does with it'
}

// A channel as a failure names it: the label, then the position the caller opened it at. Two
// clients of one run share a username often, and a frame's position restarts at every channel, so
// the label alone does not say which stream a finding is about.
function channelName (at, label) {
  return label + ' (channel ' + (at + 1) + ')'
}

// Whether a rule is about this frame. A rule whose frames are a list in this file says so, and a
// rule whose frames are the protocol tree's is asked at the version that decoded the stream:
// `value-out-of-domain` reads the tree, so a list here would be a second copy of it (#1203).
function ruleAsks (rule, name, version) {
  if (rule.frames !== null) return rule.frames.includes(name)
  return rule.asks?.(name, version) === true
}

function finding (rule, found, index, name) {
  return {
    rule: rule.id,
    warns: found.warning,
    index,
    name,
    problem: found.problem,
    message: rule.id + ' at frame ' + index + ' (' + name + '): ' + found.problem + ' — ' + evidence(found.warning)
  }
}

// The one answer: every frame walked once, every rule asked once, and one finding per broken
// rule that names both.
//
// `version` is the protocol version whose table decoded the stream, and it is not defaulted: the
// player-typed spawn rule reads that version's entity type, and a stream audited against
// another version's table would be a rule reading the wrong number. CLIENT_OBSERVATION's
// version is the client the warnings were collected from, which is a different question.
export function auditClientFrames (frames, { version } = {}) {
  if (!Array.isArray(frames)) {
    throw new TypeError('auditClientFrames takes the frames one channel received, as an array of { name, data }')
  }
  if (typeof version !== 'string' || version === '') {
    throw new TypeError('auditClientFrames takes the protocol version that decoded the stream, as { version }')
  }
  const rules = FRAME_RULES.map(rule => rule.id)
  if (frames.length === 0) {
    // Not a pass. A channel that received nothing is a fact, and an audit over nothing is not
    // a green: the run that hands this an empty list has no stream to report.
    return {
      ok: false,
      empty: true,
      frames: 0,
      rules,
      findings: [],
      message: 'audit over an empty frame list: a channel that received nothing is a fact, and an audit over nothing is not a green'
    }
  }
  const stream = newStream()
  const findings = []
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index] ?? {}
    const name = frame.name ?? null
    // Every check first, against the stream as it was before this frame, and then every record
    // this frame makes. A creation therefore never satisfies its own requirement.
    for (const rule of FRAME_RULES) {
      if (!ruleAsks(rule, name, version)) continue
      const found = rule.check?.(stream, frame, { index, version }) ?? null
      if (found !== null) findings.push(finding(rule, found, index, name))
    }
    for (const rule of FRAME_RULES) {
      if (!ruleAsks(rule, name, version)) continue
      rule.record?.(stream, frame, index)
    }
  }
  for (const rule of FRAME_RULES) {
    for (const found of rule.atEnd?.(stream, frames) ?? []) {
      findings.push(finding(rule, found, found.index, frames[found.index]?.name ?? null))
    }
  }
  // The findings are in the stream's order, so a reader follows the frames. A rule answered at
  // the end of the walk (a batch nothing closed) lands at the frame that opened it, which is
  // the frame to look at.
  findings.sort((left, right) => left.index - right.index)
  return {
    ok: findings.length === 0,
    empty: false,
    frames: frames.length,
    rules,
    findings,
    message: findings.length === 0
      ? frames.length + ' frames, and no rule broken'
      : frames.length + ' frames, ' + findings.length + ' finding' + (findings.length === 1 ? '' : 's') +
        ': ' + findings.map(entry => entry.message).join('; ')
  }
}


// #1204: the run opens about fifty channels, and one assertion reads all of them.
//
// `auditClientFrames` answers for one stream. This is the same walk over the list of streams
// the rung opened, channel by channel, and it exists because of what the alternative costs:
// one listener at each of the fifty creation sites is how a client gets added that nobody
// audits, and a run that audited the first client's join alone left the other forty-nine
// passing every rule by not being read (O81 was that assertion).
//
// A CHANNEL IS A CLIENT. `label` is the name the rung knows the client by — its username —
// because a failure has to say which client received the frame, and a frame index says
// nothing to a reader holding fifty of them. The label is not enough on its own: thirteen
// clients of the offline rung are called Attach, and a frame's position restarts at every
// channel, so a failure names the channel's own position too — `Attach (channel 13)`. That
// position is the order the caller opened them in, which is the list's order.
//
// `version` is the protocol version that decoded that channel's stream, read per channel and not
// once for the run: the rung speaks 26.1 to its own bots and 26.2 to the picker's, and one
// version's table would read another's frames.
//
// AN EMPTY CHANNEL IS A FACT, NOT A PASS. The single-stream walk already answers that; here
// the fact has a name, and the answer carries it in `empty` so a reader can see which client
// the run never listened to. It is not counted as audited either: the answer's `audited` is
// the channels that had a stream, and a run where every channel is empty is the audit over
// nothing the single-stream walk refuses, with nothing to name.
export function auditClientChannels (channels) {
  if (!Array.isArray(channels)) {
    throw new TypeError('auditClientChannels takes the channels the run opened, as an array of { label, version, frames }')
  }
  if (channels.length === 0) {
    return {
      ok: false,
      channels: 0,
      audited: 0,
      frames: 0,
      findings: [],
      empty: [],
      message: 'no channel to audit: an empty list is the run that opened nothing, and it is not a green'
    }
  }
  const findings = []
  const empty = []
  let frames = 0
  for (let at = 0; at < channels.length; at++) {
    const channel = channels[at]
    const label = channel?.label
    if (typeof label !== 'string' || label === '') {
      throw new TypeError('every channel needs a label naming the client that received it')
    }
    const named = channelName(at, label)
    // The version is the channel's own, and auditClientFrames is what refuses one that is
    // missing: a channel that does not know what decoded it is not a channel this can read.
    const audit = auditClientFrames(channel.frames, { version: channel.version })
    frames += audit.frames
    if (audit.empty) {
      empty.push(named)
      continue
    }
    for (const found of audit.findings) {
      findings.push({ ...found, channel: label, channelIndex: at + 1, message: named + ': ' + found.message })
    }
  }
  const audited = channels.length - empty.length
  const head = channels.length + (channels.length === 1 ? ' channel, ' : ' channels, ') + frames + ' frames'
  const sentences = []
  if (findings.length > 0) {
    sentences.push(findings.length + (findings.length === 1 ? ' finding: ' : ' findings: ') +
      findings.map(entry => entry.message).join('; '))
  }
  // A channel that received nothing is reported with its name and never as a stream this
  // audit read: the one list has both kinds, and a run of fifty clients is not all of them.
  if (empty.length > 0) {
    sentences.push(empty.length === 1
      ? '1 channel received nothing and was not audited: ' + empty[0]
      : empty.length + ' channels received nothing and were not audited: ' + empty.join(', '))
  }
  // The empty channels are the difference between this answer's two counts, so a run where
  // every channel is empty is the audit over nothing: it fails, and it names why.
  if (audited === 0) sentences.push('no channel received a frame, and an audit over nothing is not a green')
  return {
    ok: findings.length === 0 && audited > 0,
    channels: channels.length,
    audited,
    frames,
    findings,
    empty,
    message: findings.length === 0 && audited > 0 ? head + ', and no rule broken' + (sentences.length === 0 ? '' : '. ' + sentences.join('. ')) : head + ', ' + sentences.join('. ')
  }
}
