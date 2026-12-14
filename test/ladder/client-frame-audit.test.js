// #1201: the audit's rules, one case per warning, over frame lists written for it.
//
// The table and the walk are test/support/client-frame-audit.js. This file holds three
// things to it: that each rule fires on the frame its warning is about and names that frame,
// that a stream a client would accept passes every rule, and that the observation the table
// is (a client, a version, a date) is read rather than quoted.
//
// The frames are the decoded shape a real client hands a listener — `{ name, data }` with
// `data` the packet's params — so a case states a stream and not a socket. The landing that
// proves the same rules against a real leg and a real client is
// test/legs/spectator-frames.test.js's, the loopback rung walks its first channel's stream as
// O81, and O82 walks every channel the run opened (`auditClientChannels`, #1204).
//
// A red here is a rule that stopped reading its frame, or a rule that reads it too widely:
// the clean stream below is the second half, and it is the reason a rule may not be widened
// to catch more without a case that says what it must not catch.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CLIENT_OBSERVATION,
  CLIENT_WARNINGS,
  FRAME_RULES,
  auditClientChannels,
  auditClientFrames,
  unplacedFramesFor,
  valueDomainsFor
} from '../support/client-frame-audit.js'
import { playerEntityTypeFor } from '../../src/core/virtual-players.js'

const VERSION = '26.1'
const PLAYER_TYPE = playerEntityTypeFor(VERSION)
// The uuid #1096's log names, and one other, so a case can tell one player from two.
const PUPPET = '95241f57-3c8f-4a2f-9f2b-0f7f5f2a11aa'
const SPECTATOR = 'c1a2b3c4-d5e6-4f70-8192-a3b4c5d6e7f8'

// One decoded frame. Every builder here states the fields the rules read and nothing else,
// because a fixture that filled the whole packet would be a fixture of the protocol rather
// than of the rule.
const frame = (name, data = {}) => ({ name, data })
const login = (viewDistance = 6) => frame('login', { entityId: 42, viewDistance })
const centre = (chunkX, chunkZ) => frame('update_view_position', { chunkX, chunkZ })
const radius = viewDistance => frame('update_view_distance', { viewDistance })
const chunk = (x, z) => frame('map_chunk', { x, z })
const light = (chunkX, chunkZ) => frame('update_light', { chunkX, chunkZ })
const unload = (chunkX, chunkZ) => frame('unload_chunk', { chunkX, chunkZ })
const batchStart = () => frame('chunk_batch_start')
const batchFinished = () => frame('chunk_batch_finished', { batchSize: 1 })
const objectiveAdd = name => frame('scoreboard_objective', { name, action: 0 })
const objectiveChange = name => frame('scoreboard_objective', { name, action: 2 })
const objectiveRemove = name => frame('scoreboard_objective', { name, action: 1 })
const score = (objective, holder = 'fake-player') => frame('scoreboard_score', { itemName: holder, scoreName: objective, value: 3 })
const reset = objective => frame('reset_score', { entity_name: 'fake-player', objective_name: objective })
const teamAdd = team => frame('teams', { team, mode: 'add' })
const teamJoin = (team, player) => frame('teams', { team, mode: 'join', players: [player] })
const teamLeave = (team, player) => frame('teams', { team, mode: 'leave', players: [player] })
const playerAdd = uuid => frame('player_info', { action: { add_player: true }, data: [{ uuid }] })
const playerUpdate = uuid => frame('player_info', { action: { update_latency: true }, data: [{ uuid, latency: 20 }] })
const spawn = (entityId, uuid, type = PLAYER_TYPE) => frame('spawn_entity', { entityId, objectUUID: uuid, type })
const move = entityId => frame('rel_entity_move', { entityId })
const destroy = entityId => frame('entity_destroy', { entityIds: [entityId] })

// A stream a client accepts: one square stated, both chunk families inside it, the batch
// closed, every scoreboard and team operation behind its record, the tab list before the
// body that needs it, and an unload of a chunk the stream sent.
const clean = () => [
  login(6),
  centre(0, 0),
  batchStart(),
  chunk(0, 0),
  light(1, -2),
  batchFinished(),
  unload(0, 0),
  objectiveAdd('TAB-BelowName'),
  objectiveChange('TAB-BelowName'),
  score('TAB-BelowName'),
  reset('TAB-BelowName'),
  teamAdd('funpets_nocol'),
  teamJoin('funpets_nocol', 'Probe'),
  teamLeave('funpets_nocol', 'Probe'),
  playerAdd(PUPPET),
  playerUpdate(PUPPET),
  spawn(7, PUPPET),
  move(7),
  destroy(7),
  objectiveRemove('TAB-BelowName')
]

test('#1201 a stream a client accepts breaks no rule, and every rule ran', () => {
  const audit = auditClientFrames(clean(), { version: VERSION })
  assert.equal(audit.ok, true, audit.message)
  assert.deepEqual(audit.findings, [])
  assert.equal(audit.empty, false)
  assert.equal(audit.frames, clean().length)
  // The table is what ran, not a hand-written list: a rule that leaves the table leaves this.
  assert.deepEqual(audit.rules, FRAME_RULES.map(rule => rule.id))
  assert.equal(audit.message, clean().length + ' frames, and no rule broken')
})

test('#1201 the crafted replay the issue asks for fails all three, one line each', () => {
  // One operation for a record the stream never created, one chunk outside the square the
  // channel was told, and one batch start nothing closes. Nothing else is wrong with it, so
  // exactly three findings is the audit's answer and not a subset of a longer list.
  const audit = auditClientFrames([
    login(6),
    centre(0, 0),
    batchStart(),
    score('TAB-BelowName'),
    chunk(20, 20)
  ], { version: VERSION })

  assert.equal(audit.ok, false)
  // The findings are in the stream's order, and the batch's is at the start that opened it
  // even though only the end of the stream can answer it.
  assert.deepEqual(audit.findings.map(entry => entry.rule), [
    'batch-without-close',
    'operation-without-record',
    'chunk-outside-square'
  ])
  // One line each, and the line says which rule and which frame: a run that reads
  // "audit failed" has to re-run to find out what failed.
  assert.deepEqual(audit.findings.map(entry => [entry.index, entry.name]), [
    [2, 'chunk_batch_start'],
    [3, 'scoreboard_score'],
    [4, 'map_chunk']
  ])
  for (const entry of audit.findings) {
    assert.match(entry.message, new RegExp('^' + entry.rule + ' at frame ' + entry.index + ' \\(' + entry.name + '\\): '))
  }
  assert.match(audit.findings[1].message, /TAB-BelowName/)
  assert.match(audit.findings[1].message, /Received packet for unknown scoreboard objective/)
  assert.match(audit.findings[2].message, /chunk 20,20/)
  assert.match(audit.findings[0].message, /Loading terrain/)
  for (const id of ['operation-without-record', 'chunk-outside-square', 'batch-without-close']) {
    assert.ok(audit.message.includes(id), 'the one answer names ' + id)
  }
})

test('#1201 an audit over an empty frame list is a finding, not a green', () => {
  const audit = auditClientFrames([], { version: VERSION })
  assert.equal(audit.ok, false, 'a channel that received nothing has proved nothing')
  assert.equal(audit.empty, true)
  assert.equal(audit.frames, 0)
  assert.deepEqual(audit.findings, [])
  assert.match(audit.message, /not a green/)
})

test('#1201 the audit takes the frames one channel received and the version that decoded them', () => {
  assert.throws(() => auditClientFrames(null, { version: VERSION }), TypeError)
  assert.throws(() => auditClientFrames({ frames: [] }, { version: VERSION }), TypeError)
  // No default: the player-typed spawn rule reads one version's entity table, and a stream
  // audited against another's would be a rule reading the wrong number.
  assert.throws(() => auditClientFrames([login(6)]), TypeError)
  assert.throws(() => auditClientFrames([login(6)], {}), TypeError)
})

// One rule per warning, in the table's own order. A rule with no case here is a rule the run
// cannot tell from a rule that never fires.
test('#1201 operation-without-record: a score, a reset and a team action name their record', () => {
  const cases = [
    [[score('TAB-BelowName')], 'scoreboard_score', 'unknown scoreboard objective'],
    [[reset('TAB-BelowName')], 'reset_score', 'unknown scoreboard objective'],
    [[objectiveChange('TAB-BelowName')], 'scoreboard_objective', 'unknown scoreboard objective'],
    [[objectiveRemove('TAB-BelowName')], 'scoreboard_objective', 'unknown scoreboard objective'],
    [[teamJoin('funpets_nocol', 'Probe')], 'teams', 'unknown team'],
    [[teamLeave('funpets_nocol', 'Probe')], 'teams', 'unknown team']
  ]
  for (const [frames, name, warning] of cases) {
    const audit = auditClientFrames([login(6), centre(0, 0), ...frames], { version: VERSION })
    assert.equal(audit.ok, false, name + ' for a record nobody created must fail')
    assert.equal(audit.findings.length, 1, JSON.stringify(audit.findings))
    assert.equal(audit.findings[0].rule, 'operation-without-record')
    assert.equal(audit.findings[0].name, name)
    assert.ok(audit.findings[0].message.includes(warning), audit.findings[0].message)
  }
  // A reset that names no objective clears every score, which names no record.
  assert.equal(auditClientFrames([login(6), frame('reset_score', { entity_name: 'fake-player', objective_name: null })], { version: VERSION }).ok, true)
})

test('#1201 operation-without-record: a creation satisfies the frames after it and not itself', () => {
  // The order the walk holds: every rule checks a frame against the stream as it was before
  // that frame. An add is not required to exist before itself, and a removal is.
  const added = auditClientFrames([login(6), objectiveAdd('TAB-BelowName'), score('TAB-BelowName')], { version: VERSION })
  assert.equal(added.ok, true, added.message)
  const removed = auditClientFrames([login(6), objectiveAdd('TAB-BelowName'), objectiveRemove('TAB-BelowName'), score('TAB-BelowName')], { version: VERSION })
  assert.equal(removed.ok, false, 'a score after the removal names a record the stream no longer has')
  assert.equal(removed.findings[0].name, 'scoreboard_score')
})

test('#1201 chunk-outside-square: both chunk families, and the square the stream last told', () => {
  const outside = auditClientFrames([login(6), centre(0, 0), radius(2), chunk(9, 9)], { version: VERSION })
  assert.equal(outside.ok, false)
  assert.equal(outside.findings[0].rule, 'chunk-outside-square')
  assert.match(outside.findings[0].message, /centre 0,0, radius 2/)

  const lightOutside = auditClientFrames([login(6), centre(0, 0), radius(2), light(-3, 0)], { version: VERSION })
  assert.equal(lightOutside.ok, false, 'update_light is judged by the same square')
  assert.equal(lightOutside.findings[0].name, 'update_light')

  // The newest statement is the square, and the edge is inside it: a chunk at exactly the
  // radius is a chunk the client keeps (src/core/client-settings.js, viewSquareHolds).
  const moved = auditClientFrames([login(6), centre(0, 0), radius(2), centre(9, 9), chunk(11, 7), chunk(0, 0)], { version: VERSION })
  assert.equal(moved.ok, false, moved.message)
  assert.equal(moved.findings.length, 1, 'the chunk at the edge is inside, and the old centre is not the square')
  assert.match(moved.findings[0].message, /chunk 0,0/)

  // A square the stream never stated judges nothing, which is #1040's third argument: a
  // client handed a chunk with no square to place it in stores it.
  const noSquare = auditClientFrames([login(6), chunk(40, -40)], { version: VERSION })
  assert.equal(noSquare.ok, true, noSquare.message)
})

test('#1201 batch-without-close: a finish closes the starts before it, and only those', () => {
  const unclosed = auditClientFrames([login(6), batchStart(), chunk(0, 0)], { version: VERSION })
  assert.equal(unclosed.ok, false)
  assert.equal(unclosed.findings[0].rule, 'batch-without-close')
  assert.equal(unclosed.findings[0].index, 1, 'the finding names the start, not the end of the stream')

  // A start, a batch and a finished start: the finish closes both starts before it, because
  // the screen is one.
  const closed = auditClientFrames([login(6), batchStart(), batchStart(), chunk(0, 0), batchFinished()], { version: VERSION })
  assert.equal(closed.ok, true, closed.message)

  // A finish with no start before it closes nothing and is not a finding: the client has no
  // screen open, which is the mirror case #1096 leaves alone.
  assert.equal(auditClientFrames([login(6), batchFinished()], { version: VERSION }).ok, true)
})

test('#1201 player-info-pairing: an entry needs a body, and a body needs an entry', () => {
  const update = auditClientFrames([login(6), playerUpdate(PUPPET)], { version: VERSION })
  assert.equal(update.ok, false)
  assert.equal(update.findings[0].rule, 'player-info-pairing')
  assert.match(update.findings[0].message, /unknown player/)

  const body = auditClientFrames([login(6), spawn(7, PUPPET)], { version: VERSION })
  assert.equal(body.ok, false)
  assert.match(body.findings[0].message, /prior to sending player info/)

  // The pairing is by uuid and not by spelling: the add carries the body's own uuid with
  // hyphens, the spawn without, and the two are one player (join-synth's playerUuids).
  const paired = auditClientFrames([login(6), playerAdd(PUPPET), spawn(7, PUPPET.replace(/-/g, '').toUpperCase())], { version: VERSION })
  assert.equal(paired.ok, true, paired.message)

  // A removal takes the entry away, so a body after it names one the tab list no longer has.
  const removed = auditClientFrames([login(6), playerAdd(PUPPET), frame('player_remove', { players: [PUPPET] }), spawn(7, PUPPET)], { version: VERSION })
  assert.equal(removed.ok, false, removed.message)
  assert.equal(removed.findings[0].rule, 'player-info-pairing')

  // A body that is not a player needs no entry: the tab list is not a list of mobs.
  const mob = auditClientFrames([login(6), spawn(9, SPECTATOR, PLAYER_TYPE + 1)], { version: VERSION })
  assert.equal(mob.ok, true, mob.message)
})

test('#1201 reference-before-creation: an unload and an entity frame name a thing the stream made', () => {
  const strayUnload = auditClientFrames([login(6), unload(3, -7)], { version: VERSION })
  assert.equal(strayUnload.ok, false)
  assert.equal(strayUnload.findings[0].rule, 'reference-before-creation')
  assert.match(strayUnload.findings[0].message, /chunk 3,-7/)

  const strayMove = auditClientFrames([login(6), move(11)], { version: VERSION })
  assert.equal(strayMove.ok, false)
  assert.match(strayMove.findings[0].message, /entity 11/)

  // A body the stream created is a body its frames may name, and the client's own entity is
  // the login's: a frame about it needs no spawn, because the login is where the client learns
  // which id is itself.
  const made = auditClientFrames([
    login(6),
    move(42),
    chunk(0, 0),
    unload(0, 0),
    teamAdd('funpets_nocol'),
    playerAdd(PUPPET),
    spawn(7, PUPPET),
    move(7),
    destroy(7)
  ], { version: VERSION })
  assert.equal(made.ok, true, made.message)
})

test('#1201 the rules are an observation: dated, versioned, and every line is read', () => {
  assert.equal(CLIENT_OBSERVATION.client, 'vanilla')
  assert.match(CLIENT_OBSERVATION.version, /^\d+\.\d+$/)
  assert.match(CLIENT_OBSERVATION.date, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(CLIENT_OBSERVATION.source.length > 0)

  // Every rule names a line the observation recorded, and every line is named by a rule. A
  // rule with no line would be this file's belief rather than the client's, and a line no
  // rule cites is an observation nothing checks.
  const cited = new Set()
  for (const rule of FRAME_RULES) {
    assert.ok(rule.warns.length > 0, rule.id + ' answers no warning')
    for (const id of rule.warns) {
      assert.ok(CLIENT_WARNINGS[id] !== undefined, rule.id + ' cites ' + id + ', which the observation does not hold')
      assert.ok(CLIENT_WARNINGS[id].line.length > 0)
      cited.add(id)
    }
    assert.ok(rule.what.length > 0, rule.id + ' states no rule')
    // #1203: a rule's frames are a list here or the protocol tree's, and one of the two is what
    // says which frames it is about. A rule with neither walks nothing and reports nothing.
    if (rule.frames === null) {
      assert.equal(typeof rule.asks, 'function', rule.id + ' names no frames and asks for none')
    } else {
      assert.ok(rule.frames.length > 0, rule.id + ' walks no frame')
    }
  }
  assert.deepEqual([...cited].sort(), Object.keys(CLIENT_WARNINGS).sort(),
    'a warning the observation holds and no rule answers is a line nothing reads')
})


// #1204: the run opens about fifty channels, so the walk is over a list of them.
test('#1204 every channel is audited, and a finding names the client that received the frame', () => {
  const channels = [
    { label: 'Attach', version: VERSION, frames: clean() },
    { label: 'Bystander', version: VERSION, frames: [login(6), centre(0, 0), score('TAB-BelowName')] },
    { label: 'Onlooker', version: VERSION, frames: [login(6), centre(0, 0), ...clean().slice(1)] }
  ]
  const audit = auditClientChannels(channels)

  assert.equal(audit.ok, false, 'one channel broke a rule, so the run did')
  assert.equal(audit.channels, 3, 'every channel the caller handed is counted')
  assert.equal(audit.findings.length, 1, JSON.stringify(audit.findings))
  // Which client, then which frame: a reader with fifty channels needs the first.
  assert.equal(audit.findings[0].channel, 'Bystander')
  assert.equal(audit.findings[0].channelIndex, 2)
  assert.equal(audit.findings[0].name, 'scoreboard_score')
  assert.match(
    audit.findings[0].message,
    /^Bystander \(channel 2\): operation-without-record at frame 2 \(scoreboard_score\): /
  )
  assert.match(audit.message, /3 channels/)
  assert.match(audit.message, /Bystander/)
})

test('#1204 a channel that received nothing is a fact about the run, not a pass', () => {
  // A client the front refused, or one that never left configuration, receives no play
  // frame. It is named in `empty`, counted out of `audited`, and never read as a pass:
  // the run's own fifty clients are not fifty streams.
  const audit = auditClientChannels([
    { label: 'Attach', version: VERSION, frames: clean() },
    { label: 'Late', version: VERSION, frames: [] }
  ])
  assert.equal(audit.ok, true, audit.message)
  assert.equal(audit.channels, 2)
  assert.equal(audit.audited, 1, 'the empty channel is not one this audit read')
  assert.deepEqual(audit.empty, ['Late (channel 2)'], 'the answer names the channel that received nothing')
  assert.deepEqual(audit.findings, [], 'and it is reported as a fact, not as a broken rule')
  assert.match(audit.message, /Late \(channel 2\)/)
  assert.match(audit.message, /not audited/)
  assert.match(audit.message, /1 channel received nothing/)

  // A list where nothing arrived is the audit over nothing, which is not a green.
  const allEmpty = auditClientChannels([
    { label: 'Attach', version: VERSION, frames: [] },
    { label: 'Second', version: VERSION, frames: [] }
  ])
  assert.equal(allEmpty.ok, false)
  assert.equal(allEmpty.audited, 0)
  assert.match(allEmpty.message, /an audit over nothing is not a green/)

  // Zero channels is the same fact with nothing to name.
  const none = auditClientChannels([])
  assert.equal(none.ok, false)
  assert.equal(none.channels, 0)
  assert.match(none.message, /no channel/)
})

test('#1204 two channels with one username are told apart by the channel the finding names', () => {
  // Thirteen clients of the offline rung are called Attach, and a frame's position restarts at
  // every channel: the label alone would leave a reader unable to say which stream broke a rule.
  const audit = auditClientChannels([
    { label: 'Attach', version: VERSION, frames: clean() },
    { label: 'Attach', version: VERSION, frames: [login(6), centre(0, 0), score('TAB-BelowName')] }
  ])
  assert.equal(audit.ok, false)
  assert.deepEqual(audit.findings.map(entry => [entry.channel, entry.channelIndex]), [['Attach', 2]])
  assert.match(audit.findings[0].message, /^Attach \(channel 2\): /)
  assert.doesNotMatch(audit.findings[0].message, /^Attach: /)
})

test('#1204 each channel is read against the version that decoded it', () => {
  // One stream, two versions, and a rule that answers differently: a player body's entity type is
  // a number the two trees disagree about, so the same frame is a player's spawn in 26.2 and a
  // mob's in 26.1. A walk that read one version for every channel would report both bodies or
  // neither, and this case fails either way.
  const playerIn262 = playerEntityTypeFor('26.2')
  assert.notEqual(playerIn262, playerEntityTypeFor('26.1'), 'the two trees state different ids for a player body')
  const frames = [login(6), spawn(7, PUPPET, playerIn262)]

  const audit = auditClientChannels([
    { label: 'Attach', version: '26.1', frames },
    { label: 'Second', version: '26.2', frames }
  ])
  assert.equal(audit.ok, false)
  assert.deepEqual(audit.findings.map(entry => entry.channel), ['Second'],
    'the body needs a tab-list entry in 26.2 and is a mob in 26.1')
  assert.equal(audit.findings[0].rule, 'player-info-pairing')
})

// --- #1203: a value the client cannot decode ------------------------------------------------
//
// The crafted frame the issue reports: play toClient difficulty id 0x0a, bytes 0a0900. The name
// is legal, the frame parses whole, the wire checker passes, and a vanilla client throws
// 'No enum constant' and disconnects. It goes through the real checker first, so a failure here
// is the audit's and not the checker's.
test('#1203 a field value the protocol data gives no entry is a finding, and the wire checker is not what found it', async () => {
  const { createWireChecker } = await import('../../src/core/wire-check.js')
  const mc = (await import('minecraft-protocol')).default

  const bytes = Buffer.from('0a0900', 'hex')
  const checker = createWireChecker({ version: VERSION })
  const checked = checker.check({ state: 'play', name: 'difficulty', buffer: bytes })
  assert.equal(checked.ok, true, 'the checker takes the frame whole: ' + JSON.stringify(checked))
  assert.equal(checked.consumed, 3)
  assert.equal(checked.leftover, 0)

  const deserializer = mc.createDeserializer({ state: 'play', isServer: false, version: VERSION, noErrorLogging: true })
  const decoded = deserializer.parsePacketBuffer(bytes)
  assert.deepEqual(decoded.data.params, { difficulty: 9, difficultyLocked: false },
    'the decoder answers the number the mapping has no name for')

  // The decoded frame, in the shape a listener hands over: the packet's name and its params.
  const audit = auditClientFrames([login(6), { name: decoded.data.name, data: decoded.data.params }], { version: VERSION })
  assert.equal(audit.ok, false)
  assert.equal(audit.findings.length, 1, JSON.stringify(audit.findings))
  assert.equal(audit.findings[0].rule, 'value-out-of-domain')
  assert.equal(audit.findings[0].name, 'difficulty')
  // The frame, the field, the value, and the domain it left.
  assert.match(audit.findings[0].message, /^value-out-of-domain at frame 1 \(difficulty\): /)
  assert.match(audit.findings[0].message, /difficulty/)
  assert.match(audit.findings[0].message, /9/)
  assert.match(audit.findings[0].message, /peaceful, easy, normal, hard/)
})

test('#1203 the mapper half of a frame is checked, and a value inside the domain passes', () => {
  const legal = auditClientFrames([login(6), frame('difficulty', { difficulty: 'hard', difficultyLocked: true })], { version: VERSION })
  assert.equal(legal.ok, true, legal.message)
  // The mapped name is what a decode of a legal byte answers, and a raw ordinal is what a
  // fixture that read the data's keys states: both are the same value to the client.
  assert.equal(auditClientFrames([login(6), frame('difficulty', { difficulty: 3, difficultyLocked: false })], { version: VERSION }).ok, true)

  const reason = auditClientFrames([login(6), frame('game_state_change', { reason: 14, gameMode: 0 })], { version: VERSION })
  assert.equal(reason.ok, false)
  assert.equal(reason.findings[0].name, 'game_state_change')
  assert.match(reason.findings[0].message, /14/)

  // A field the frame did not carry is not a field with a bad value: an optional field and a
  // switch arm the frame selected nothing for are both absent from the decoded params.
  assert.equal(auditClientFrames([login(6)], { version: VERSION }).ok, true)
})

test('#1203 a switch discriminant is not a domain this table can hold, and the rule does not pretend', () => {
  // The blind spot as a case (#1203, amended): boss_bar action 1 is REMOVE -- legal, it carries
  // no fields -- and action 9 carries none either. A client accepts the first and throws on the
  // second, and the two decode to the same object, so nothing in the table can tell them apart.
  // A rule that reds both is a rule that reds a frame a vanilla client accepts.
  const remove = auditClientFrames([login(6), frame('boss_bar', { entityUUID: PUPPET, action: 1 })], { version: VERSION })
  assert.equal(remove.ok, true, remove.message)
  const unknownAction = auditClientFrames([login(6), frame('boss_bar', { entityUUID: PUPPET, action: 9 })], { version: VERSION })
  assert.equal(unknownAction.ok, true, 'this rule cannot see it, and the module says so: ' + unknownAction.message)

  // The same for a mapper's own switch: teams remove names no arm either, and it is a legal
  // frame once the team exists.
  assert.equal(
    auditClientFrames([login(6), teamAdd('funpets_nocol'), frame('teams', { team: 'funpets_nocol', mode: 'remove' })], { version: VERSION }).ok,
    true
  )
})

test('#1203 the domain reader covers every mapper field the play tree states, at each version', async () => {
  const minecraftData = (await import('minecraft-data')).default
  for (const version of ['26.1', '26.2']) {
    const types = minecraftData(version).protocol.play.toClient.types
    const names = Object.values(types.packet[1][0].type[1].mappings)
    // Every top-level mapper field the tree states is one the reader holds, so a frame the data
    // gives a domain to cannot leave the walk silently: a mapper added to the tree fails here.
    let stated = 0
    for (const name of names) {
      const layout = types['packet_' + name] ?? types['packet_common_' + name] ?? types[name]
      const fields = Array.isArray(layout?.[1]) ? layout[1] : []
      for (const field of fields) {
        if (Array.isArray(field.type) && field.type[0] === 'mapper') stated++
      }
    }
    const domains = valueDomainsFor(version)
    const held = [...domains.values()].reduce((count, entry) => count + entry.mappers.length, 0)
    assert.equal(held, stated, version + ': every mapper field the tree states is read, and no other')
    assert.ok(held > 0, version + ': the tree states at least one')
    // The one frame the tree gives no field list to is the void one. Anything else here is a
    // layout this reader stopped resolving, which is the silent hole #1203 warns about: the
    // eight frames both states share keep their layout under `packet_common_` in the protocol's
    // own types, and an alias like `spawn_position -> RespawnData` is the third spelling.
    assert.deepEqual(unplacedFramesFor(version), ['bundle_delimiter'],
      version + ': every frame but the void one has a readable layout')
  }
})
