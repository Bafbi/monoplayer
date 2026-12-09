// #1139: docs/product-core.md's copy of the clientbound decision table, and the module that owns it.
//
// The page's "Clientbound policy (containment)" section listed the frames of a decision in its Use
// column, by hand, and the list drifted twice. The `live_only` cell named three of the six frames
// the module holds: #1027's `player_info` and #1028's `teams` and `scoreboard_objective` were
// missing, and a cell that names half a list is worse than none, because the next reader takes the
// survivors as the whole of it. The paragraph under the table drifted the other way: it called
// `player_chat` blocked, which the policy relays live, and it left out the two families that set
// carries. #1135 had to repair the `cache_only` row for the same reason, because its own change made
// the row wrong. Nothing read a cell: test/core/clientbound-policy.test.js holds the module to the
// vendored protocol, and no case read the page.
//
// Two answers were open, and pointing at the sets won on cost.
//
//   A guarded enumeration keeps six-to-130 names on the page. Every decision a frame moves is then
//   two edits, one in the module and one in a design page, and the guard can only prove the two
//   landed together. That tax is what the page already paid, and it is why the copy drifted twice.
//
//   A pointer is one edit and no maintenance: the row says what a decision means and names the set
//   that answers for it, and the module answers what the set holds. The page's own neighbour states
//   the same rule ("Not cacheable: whatever `clientbound-policy.js` answers `cache: false` for"),
//   #932 settled it for the spectator frames, #949 for the skin event list, and #340 for the module
//   map's row. AGENTS.md's "Where a fact lives" asks for it: prose carries what the code cannot, and
//   membership is not that.
//
// So the page states no frame, and the three cases below hold the property rather than a list.
//
//   the cells    the Decision column is the module's DECISION values, one row each, and a row's
//                three yes/no cells are what `clientboundPolicy` answers for a frame that decision
//                covers. The representative frame is the first one the vendored 26.2 protocol names
//                under that decision, so a frame that moves needs no edit here.
//   the pointer  no word in the section is a name the policy classifies, and every SCREAMING_CASE
//                name the section writes in backticks is an export of the module. A page that lists
//                a frame fails the first; a set renamed in the module and not on the page, or the
//                other way round, fails the second.
//   the findings a page built in this file carries the two drifts #1139 found, and a set renamed on
//                the page, so the comparison is proved on red as well as green: a guard that only
//                ever saw this page agree would be a guard nobody knows the shape of.
//
// What is compared is names, not sentences. An English word that is also a frame name counts as a
// finding, and the fix is the same either way: name the set.
//
// Not read here: docs/testing-ladder.md's prediction table, whose `live_only` row states what a run
// observes on two connections rather than which frames the set holds. Its rows are
// `PREDICTIONS` in src/ladder/client-parity.js, and a seventh decision would leave that page short;
// #1146 carries that, as a fact outside this change.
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
const columns = answer => [['Cache', 'cache'], ['Relay live', 'relay'], ['Replay', 'replay']]
  .map(([label, key]) => ({ label, key, says: answer[key] }))

// A decision's representative frame, read off the vendored protocol rather than listed here. A
// decision the protocol classifies nothing under is a finding, not a thrown assertion, because the
// case below reports what a reader has to repair.
function representative (decision) {
  return protocolNames('play').slice().sort().find(name =>
    clientboundPolicy('play', name).decision === decision
  ) ?? null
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
        'Add the row: the table states a cache, relay and replay answer per decision, and ' +
        GUARD + ' reads the Decision column.')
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
    for (const { label, key, says } of columns(answer)) {
      if (row[key] === yesNo(says)) continue
      findings.push(PAGE + '\'s ' + decision + ' row states ' + label + ' ' + row[key] + ', and ' +
        MODULE + ' answers ' + key + ': ' + says + ' for ' + name + '. The row restates the module, ' +
        'so the cell moves with it.')
    }
  }
  return findings
}

// Every word of the section the policy answers for, which is every frame name it may not use.
function frameFindings (text) {
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9_]*/g) ?? [])
  return [...words]
    .filter(word => clientboundPolicy('play', word).unknown === false ||
      clientboundPolicy('configuration', word).unknown === false)
    .sort()
    .map(word => PAGE + '\'s containment section names ' + word + ', which ' + MODULE +
      ' classifies as a frame. Membership is the module\'s answer, so the section names the set that ' +
      'holds it (PLAY_LIVE_ONLY, PLAY_BLOCK, and so on) and never a member. A name here drifts the ' +
      'moment the frame moves or the set grows, which is what #1139 found.')
}

// Every SCREAMING_CASE name the section writes in backticks, against the module's exports.
function pointerFindings (text) {
  const spans = [...text.matchAll(/`([^`]+)`/g)].map(match => match[1])
  const named = [...new Set(spans.filter(span => /^[A-Z][A-Z0-9_]*$/.test(span)))].sort()
  return named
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
  const named = [...text.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map(match => match[1])
  assert.ok(named.length > 0,
    PAGE + '\'s containment section names the sets a row points a reader at, in backticks')
  assert.deepEqual(frameFindings(text), [])
  assert.deepEqual(pointerFindings(text), [])
})

// Both drifts #1139 found, and a set renamed on the page: the comparison is read against a page
// built here, so these cases prove the red they were written for rather than this page alone.
test('a page that lists a frame, drops a row or renames a set is a finding that names the repair', () => {
  const drifted = section(page).replace(
    'relayed while a client is attached, never replayed, `PLAY_LIVE_ONLY`',
    'chat, `ping_response`, `nbt_query_response`'
  )
  assert.notEqual(drifted, section(page), 'the fixture swaps the live_only cell, which is what drifted')
  const names = frameFindings(drifted).join(' ')
  assert.match(names, /names nbt_query_response, which/, 'the finding names the frame the page added')
  assert.match(names, /names ping_response, which/, 'and the other one')
  assert.match(names, /names the set that holds it/, 'and the edit, which is to name the set')

  const prose = section(page).replace('Unknown names', 'Blocked frames: `transfer` and `kick_disconnect`. Unknown names')
  assert.match(frameFindings(prose).join(' '), /names kick_disconnect, which/,
    'a frame named in the paragraph under the table is a finding too, which is the second drift')

  const short = section(page).split('\n').filter(line => !line.startsWith('| `control` |')).join('\n')
  assert.match(rowFindings(short).join(' '), /has no row for the control decision/,
    'a deleted row is a finding that names the decision')

  const flipped = section(page).replace('| `cache_only` | yes | no | yes |', '| `cache_only` | yes | yes | yes |')
  assert.match(rowFindings(flipped).join(' '), /cache_only row states Relay live yes/,
    'a cell the module contradicts is a finding that names the row and the column')

  const renamed = section(page).replace('`PLAY_LIVE_ONLY`', '`PLAY_LIVE_STREAM`')
  assert.match(pointerFindings(renamed).join(' '), /names PLAY_LIVE_STREAM, and src\/core\/clientbound-policy\.js exports no such name/,
    'a pointer to a name the module does not export is a finding named after the pointer')

  assert.deepEqual([...rowFindings(section(page)), ...frameFindings(section(page)), ...pointerFindings(section(page))], [],
    'and the page as it stands is the page with nothing to repair')
})
