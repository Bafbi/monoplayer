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
const protocol = JSON.parse(fs.readFileSync(
  path.join(ROOT, 'vendor/minecraft-data-26.2/data/pc/26.2/protocol.json'), 'utf8'
))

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
        'names both states\' sets and a reader who needs the other state is not sent to one.')
    }
  }
  return findings
}

// Every word of the section the policy answers for, which is every clientbound frame name it may not
// use. A serverbound name is not classified here, which is why the control paragraph may say the
// client answers a pack with `resource_pack_receive` and this comparison stays quiet.
function frameFindings (text) {
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? [])
  return [...words]
    .filter(word => decisionOf(word) !== null)
    .sort()
    .map(word => PAGE + '\'s containment section names ' + word + ', which ' + MODULE +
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

test('the page\'s decision table is the policy\'s, row for row', () => {
  const table = rows(section(page))
  assert.ok(table.size > 0, PAGE + ' carries the decision table, one row per decision')
  assert.deepEqual(rowFindings(section(page)), [])
})

test('the section points at the sets and names no frame', () => {
  const text = section(page)
  assert.ok(setNames(text).length > 0,
    PAGE + '\'s containment section names the sets a row points a reader at, in backticks')
  assert.deepEqual(frameFindings(text), [])
  assert.deepEqual(pointerFindings(text), [])
})

// The drifts #1139 found, and the three shapes a later edit can take: the comparison is read against
// a page built here, so these cases prove the red they were written for rather than this page alone.
test('a page that lists a frame, drops a set, a row or a cell, or renames a set, is a named finding', () => {
  const text = section(page)

  const drifted = text.replace(
    'relayed while a client is attached, never replayed, `PLAY_LIVE_ONLY`',
    'chat, `ping_response`, `nbt_query_response`'
  )
  assert.notEqual(drifted, text, 'the fixture swaps the live_only cell, which is what drifted')
  const named = frameFindings(drifted).join(' ')
  assert.match(named, /names nbt_query_response, which/, 'the finding names the frame the page added')
  assert.match(named, /names ping_response, which/, 'and the other one')
  assert.match(named, /names the set that holds it/, 'and the edit, which is to name the set')

  const prose = text.replace('Unknown names', 'Blocked frames: `transfer` and `kick_disconnect`. Unknown names')
  assert.match(frameFindings(prose).join(' '), /names kick_disconnect, which/,
    'a frame named in the paragraph under the table is a finding too, which is the second drift')

  const half = text.replace('`PLAY_ORDINARY` and `CONFIG_ORDINARY`', '`PLAY_ORDINARY`')
  assert.match(rowFindings(half).join(' '), /state row names no CONFIG_ORDINARY/,
    'a row that names one state\'s set is a finding that names the set')

  const short = text.split('\n').filter(line => !line.startsWith('| `control` |')).join('\n')
  assert.match(rowFindings(short).join(' '), /has no row for the control decision/,
    'a deleted row is a finding that names the decision')

  const flipped = text.replace('| `cache_only` | yes | no | yes |', '| `cache_only` | yes | yes | yes |')
  assert.match(rowFindings(flipped).join(' '), /cache_only row states Relay live yes/,
    'a cell the module contradicts is a finding that names the row and the column')

  const renamed = text.replace('`PLAY_LIVE_ONLY`', '`PLAY_LIVE_STREAM`')
  assert.match(pointerFindings(renamed).join(' '), /names PLAY_LIVE_STREAM, and src\/core\/clientbound-policy\.js exports no such name/,
    'a pointer to a name the module does not export is a finding named after the pointer')

  assert.deepEqual([...rowFindings(text), ...frameFindings(text), ...pointerFindings(text)], [],
    'and the page as it stands is the page with nothing to repair')
})
