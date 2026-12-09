// #1139: docs/product-core.md's copy of the clientbound decision table, and the module that owns it.
//
// The page's "Clientbound policy (containment)" section listed the frames of a decision in its Use
// column, by hand, and the list drifted twice. The `live_only` cell named `ping_response` and
// `nbt_query_response` beside the word chat, while the module holds two families and the chat group
// on top of those (#1027's `player_info`, #1028's `teams` and `scoreboard_objective`). A cell that
// names half a list is worse than none, because the next reader takes the survivors as the whole of
// it. The paragraph under the table drifted the other way: it called `player_chat` blocked, which
// the policy relays live, and it left out `tracked_waypoint` and `boss_bar`, which that set carries.
// #1135 had to repair the `cache_only` row for the same reason, because its own change made the row
// wrong. Nothing read a cell: test/core/clientbound-policy.test.js holds the module to the vendored
// protocol, and no case read the page.
//
// Two answers were open, and pointing at the sets won on cost.
//
//   A guarded enumeration keeps every member of every set on the page. Each decision a frame moves is
//   then two edits, one in the module and one in a design page, and the guard can only prove the two
//   landed together. That tax is what the page already paid, and it is why the copy drifted twice.
//
//   A pointer is one edit and no maintenance: the row says what a decision means and names the sets
//   that answer for it, and the module answers what a set holds. The page's own neighbour states the
//   same rule ("Not cacheable: whatever `clientbound-policy.js` answers `cache: false` for"), #932
//   settled it for the spectator frames, #949 for the skin event list, and #340 for the module map's
//   row. AGENTS.md's "Where a fact lives" asks for it: prose carries what the code cannot, and
//   membership is not that.
//
// So the page states no frame, and the cases below hold the properties rather than a list:
//
//   the cells    the Decision column is the module's DECISION values, one row each, and a row's three
//                yes/no cells are what `clientboundPolicy` answers for a frame that decision covers.
//                The representative frame is the first one the vendored 26.2 protocol names under that
//                decision, so a frame that moves needs no edit here.
//   the sets     a row names every set the module holds for its decision, both states included. The
//                section covers play and configuration, so a row that names one state's set points a
//                reader at half its answer.
//   the pointer  no word in the section is a name the policy classifies, and every SCREAMING_CASE
//                name the section writes in backticks is an export of the module. A page that lists a
//                frame fails the first. A set renamed in the module and not on the page fails the
//                second.
//   the findings a page built in this file carries the two drifts #1139 found, a set dropped from a
//                row, a row deleted, a cell flipped and a pointer renamed. The comparisons are proved
//                on red as well as green, because a guard that only ever saw this page agree would be
//                a guard nobody knows the shape of.
//
// What is compared is names, not sentences. An English word that is also a frame name counts as a
// finding, and the fix is the same either way, which is to name the set.
//
// Not read here: docs/testing-ladder.md's prediction table, whose `live_only` row states what a run
// observes on two connections rather than which frames a set holds. Its rows are `PREDICTIONS` in
// src/ladder/client-parity.js, so a decision the page is missing would leave the table short. #1146
// carries that, as a fact outside this change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as policy from '../../src/core/clientbound-policy.js'

const { DECISION, clientboundPolicy } = policy

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PAGE = 'docs/product-core.md'
const MODULE = 'src/core/clientbound-policy.js'
const GUARD = 'test/tooling/product-core-clientbound-table.test.js'
// The section is the page's whole answer to what a clientbound frame is, from the sentence that
// names the table to the paragraph that names its readers. Both markers are that paragraph's own
// words, so a rewrite of the section fails here rather than leaving the slice empty and green.
const OPEN = 'is the one decision table for every'
const CLOSE = '\nThe router, `state-cache`'

const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')
const page = read(PAGE)
const SERVICE = read('src/service/monoplayer.js')
const LIVE_FRONT = read('src/legs/live-front.js')
const protocol = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'vendor/minecraft-data-26.2/data/pc/26.2/protocol.json'), 'utf8'
))

// The vendored tree names its clientbound packets under `types.packet[1][0].type[1].mappings`: a
// positional walk, and the one place this file reads it.
const protocolNames = state =>
  Object.values(protocol[state].toClient.types.packet[1][0].type[1].mappings)

function section (text) {
  const open = text.indexOf(OPEN)
  assert.ok(open > 0, PAGE + ' still opens the containment section with ' + JSON.stringify(OPEN))
  const close = text.indexOf(CLOSE, open)
  assert.ok(close > open, PAGE + ' still ends that section before ' + JSON.stringify(CLOSE.trim()) +
    ', which is where the next claim starts')
  return text.slice(text.lastIndexOf('\n', open) + 1, close)
}

function rows (text) {
  const found = new Map()
  for (const match of text.matchAll(/^\| `([a-z_]+)` \| (yes|no) \| (yes|no) \| (yes|no) \| (.*) \|$/gm)) {
    found.set(match[1], { cache: match[2], relay: match[3], replay: match[4], use: match[5].trim() })
  }
  return found
}

const yesNo = value => (value ? 'yes' : 'no')

// Every SCREAMING_CASE name the text writes in backticks: the sets a row points a reader at.
function setNames (text) {
  return [...new Set([...text.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map(match => match[1]))].sort()
}

// A decision's representative frame, read off the vendored protocol rather than listed here. A
// decision the protocol classifies nothing under is a finding, not a thrown assertion, because the
// case below reports what a reader has to repair.
function representative (decision) {
  return protocolNames('play').slice().sort().find(name =>
    clientboundPolicy('play', name).decision === decision
  ) ?? null
}

function decisionOf (name) {
  const play = clientboundPolicy('play', name)
  if (play.unknown === false) return play.decision
  const configuration = clientboundPolicy('configuration', name)
  return configuration.unknown ? null : configuration.decision
}

// The sets a row has to name: every exported set whose members the module classifies as that decision,
// less one whose members another such set already holds. CONFIG_ORDINARY is its own answer for the
// state decision, and CHAT_FRAMES is inside PLAY_LIVE_ONLY, so only the first is a set a row owes.
function setsFor (decision) {
  const candidates = Object.entries(policy)
    .filter(([, value]) => value instanceof Set)
    .map(([name, value]) => ({ name, members: [...value] }))
    .filter(set => set.members.length > 0 &&
      set.members.every(member => decisionOf(member) === decision))
  return candidates
    .filter(set => !candidates.some(other =>
      other !== set && set.members.every(member => other.members.includes(member))))
    .map(set => set.name)
    .sort()
}

// The page's rows against the module, one sentence per repair.
function rowFindings (text) {
  const table = rows(text)
  const declared = Object.values(DECISION)
  /** @type {string[]} */
  const findings = []
  for (const decision of declared) {
    if (!table.has(decision)) {
      findings.push(PAGE + ' has no row for the ' + decision + ' decision ' + MODULE + ' declares. ' +
        'Add the row: the table states a cache, relay and replay answer per decision, and ' + GUARD +
        ' reads the Decision column.')
    }
  }
  for (const named of table.keys()) {
    if (!declared.includes(named)) {
      findings.push(PAGE + ' has a row for ' + named + ', and ' + MODULE + ' declares no such ' +
        'decision. Delete the row: a decision nothing answers is a fact no module holds.')
    }
  }
  for (const decision of declared) {
    const row = table.get(decision)
    if (!row) continue
    const name = representative(decision)
    if (name === null) {
      findings.push(MODULE + ' classifies no play frame as ' + decision + ', and ' + PAGE + ' has a ' +
        'row for it. Either the decision is gone from the table, or the protocol this guard reads is ' +
        'not the one that module serves.')
      continue
    }
    const answer = clientboundPolicy('play', name)
    for (const [label, key] of [['Cache', 'cache'], ['Relay live', 'relay'], ['Replay', 'replay']]) {
      if (row[key] === yesNo(answer[key])) continue
      findings.push(PAGE + '\'s ' + decision + ' row states ' + label + ' ' + row[key] + ', and ' +
        MODULE + ' answers ' + key + ': ' + answer[key] + ' for ' + name + '. The row restates the ' +
        'module, so the cell moves with it.')
    }
    for (const set of setsFor(decision)) {
      if (row.use.includes('`' + set + '`')) continue
      findings.push(PAGE + '\'s ' + decision + ' row names no ' + set + ', and ' + MODULE + ' holds ' +
        'that set for the decision. The decision is one table over play and configuration, so the row ' +
        'names both states\' sets. A row that names one of them leaves the other state\'s frames ' +
        'unnamed.')
    }
  }
  return findings
}

// Every word of the section the policy answers for, which is every clientbound frame name the section
// may not use. A serverbound name is not one: the policy classifies clientbound frames, so a sentence
// about what a client answers stays quiet here.
function frameFindings (text, where = PAGE + '\'s containment section') {
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? [])
  return [...words]
    .filter(word => decisionOf(word) !== null)
    .sort()
    .map(word => where + ' names ' + word + ', which ' + MODULE +
      ' classifies as a frame. Membership is the module\'s answer, so the section names the set that ' +
      'holds it (PLAY_LIVE_ONLY, PLAY_BLOCK, and so on) and never a member. A name here drifts the ' +
      'moment the frame moves or the set grows, which is what #1139 found.')
}

// Every set the section names, against the module's exports.
function pointerFindings (text) {
  return setNames(text)
    .filter(name => !(name in policy))
    .map(name => PAGE + '\'s containment section names ' + name + ', and ' + MODULE + ' exports no ' +
      'such name. The page points at the set that answers for a decision, so the pointer has to be ' +
      'one a reader can follow: rename it on the page, or in the module and here.')
}

const TEXT = section(page)

// #1150: the paragraph under the section is the last-write gate's, and it named a blocked frame
// only. #1138 gave the gate a second subject, a `cache_only` frame written while a client is in
// play, so the sentence is narrower than the code and the page is the shipped design. The gate
// is `mayCrossToFront` (src/core/clientbound-policy.js), and what the page has to name is that
// function and the marker that sends `fromReplay` true. `writeSynthFrame` sets `replay: true`, and
// src/legs/live-front.js passes it as `fromReplay`, which is the one `cache_only` write the gate
// crosses on. The paragraph sits outside the section above (CLOSE ends the slice), so this is
// where a case about it belongs. It is held to the same rule, a reader is pointed at the decision
// and never at a frame name, and each of the three names is read against the module that holds it
// rather than against this copy, so a rename fails here instead of leaving the page pointing at
// nothing.
test('#1150 the gate paragraph names the function that decides and where the replay is marked', () => {
  const at = page.indexOf(CLOSE)
  assert.ok(at > 0, PAGE + ' still ends the containment section before ' + JSON.stringify(CLOSE.trim()))
  const end = page.indexOf('\n\n', at + 1)
  const paragraph = page.slice(at, end === -1 ? page.length : end)

  for (const symbol of ['mayCrossToFront', 'writeSynthFrame', 'fromReplay']) {
    assert.ok(paragraph.includes('`' + symbol + '`'),
      PAGE + '\'s gate paragraph does not name `' + symbol + '`. The gate is ' + symbol +
        '\'s answer, and the replay is the one `cache_only` write it admits, so the paragraph ' +
        'names it rather than describing it: a reader asking what stops a live `cache_only` frame ' +
        'finds the function (#1150)')
  }
  assert.ok(paragraph.includes('replay: true'),
    PAGE + '\'s gate paragraph no longer says how the replay\'s write is marked. `writeSynthFrame` ' +
      'puts `replay: true` in the meta, and that marker is what the gate admits (#1138, #1150)')

  // The three names are the modules' to keep. A copy of a name here is what #1139's guard exists
  // to prevent one level up, and a rename would leave the page pointing at a symbol nothing holds.
  assert.ok('mayCrossToFront' in policy, MODULE + ' no longer exports mayCrossToFront, and ' +
    PAGE + ' names it as the gate: restore the export, or move the page')
  assert.match(SERVICE, /function writeSynthFrame \(/, 'src/service/monoplayer.js no longer builds ' +
    'the synth write in writeSynthFrame, and ' + PAGE + ' says that is where the replay is marked')
  assert.match(LIVE_FRONT, /fromReplay: meta\.replay === true/, 'src/legs/live-front.js no longer ' +
    'hands meta.replay to the gate as fromReplay, and ' + PAGE + ' says it does')

  assert.deepEqual(frameFindings(paragraph, PAGE + '\'s gate paragraph'), [],
    'and the paragraph names no frame: the two subjects are decisions, and the frames are the sets\'')
})

test('the page\'s decision table is the policy\'s, row for row', () => {
  assert.ok(rows(TEXT).size > 0, PAGE + ' carries the decision table, one row per decision')
  assert.deepEqual(rowFindings(TEXT), [])
})

test('the section points at the sets and names no frame', () => {
  assert.ok(setNames(TEXT).length > 0,
    PAGE + '\'s containment section names the sets a row points a reader at, in backticks')
  assert.deepEqual(frameFindings(TEXT), [])
  assert.deepEqual(pointerFindings(TEXT), [])
})

// The drifts #1139 found, and the shapes a later edit can take: each row builds the page it reads, so
// the comparison is proved on red as well as on this page. A row whose edit stops landing is a finding
// of its own: the fixture has to be the page, or the case below would blame a drift nobody made.
const DRIFTS = [
  {
    what: 'the drifted live_only cell, put back',
    edit: text => text.replace(
      'relayed while a client is attached, never replayed, `PLAY_LIVE_ONLY`',
      'chat, `ping_response`, `nbt_query_response`'
    ),
    read: frameFindings,
    says: [/names nbt_query_response, which/, /names ping_response, which/, /names the set that holds it/]
  },
  {
    what: 'the blocked-frames paragraph, put back',
    edit: text => text.replace(
      'Unknown names',
      'Blocked frames: `transfer` and `kick_disconnect`. Unknown names'
    ),
    read: frameFindings,
    says: [/names kick_disconnect, which/]
  },
  {
    what: 'a row that names one state\'s set',
    edit: text => text.replace('`PLAY_ORDINARY` and `CONFIG_ORDINARY`', '`PLAY_ORDINARY`'),
    read: rowFindings,
    says: [/state row names no CONFIG_ORDINARY/]
  },
  {
    what: 'a decision whose row is gone',
    edit: text => text.split('\n').filter(line => !line.startsWith('| `control` |')).join('\n'),
    read: rowFindings,
    says: [/has no row for the control decision/]
  },
  {
    what: 'a cell the module contradicts',
    edit: text => text.replace('| `cache_only` | yes | no | yes |', '| `cache_only` | yes | yes | yes |'),
    read: rowFindings,
    says: [/cache_only row states Relay live yes/]
  },
  {
    what: 'a pointer to a name the module does not export',
    edit: text => text.replace('`PLAY_LIVE_ONLY`', '`PLAY_LIVE_STREAM`'),
    read: pointerFindings,
    says: [/names PLAY_LIVE_STREAM, and src\/core\/clientbound-policy\.js exports no such name/]
  }
]

test('a page that lists a frame, drops a set, a row or a cell, or renames a set, is a named finding', () => {
  for (const drift of DRIFTS) {
    const built = drift.edit(TEXT)
    assert.notEqual(built, TEXT, drift.what + ' no longer lands, so its finding below is not the ' +
      'comparison. Move the fixture to the wording the page uses now.')
    const findings = drift.read(built).join(' ')
    for (const says of drift.says) {
      assert.match(findings, says, drift.what + ': the finding has to name the repair, and ' +
        JSON.stringify(says.source) + ' is what a reader acts on.')
    }
  }
  assert.deepEqual([...rowFindings(TEXT), ...frameFindings(TEXT), ...pointerFindings(TEXT)], [],
    'and the page as it stands is the page with nothing to repair')
})
