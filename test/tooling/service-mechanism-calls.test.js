// #1076: a case under test/service/ may not perform the mechanism it names.
//
// The bug this is written from: the case "#1063 a claim after a followed transfer takes the
// body nobody claims" reached the post-transfer state by calling `backendLeg.setTarget(MOVED)`
// and `warmABody(rig.backendLeg)` itself. It then asserted the claim on the state those two
// calls built. The re-point and the join are the two things the service does on a follow, and
// the product does not reach that state that way. So the case covered a branch the live lane
// cannot execute, and every review it passed read it as covering the ticket.
//
// The rule is mechanical because the substitution is: both names belong to the rig in
// test/support/harness.js, where each is wrapped in a function that says which mechanism it
// stands in for. A service case reaches a followed move through `followATransfer`, a body that
// answers through `theBackendSendsItsJoin`, and a leg the composition root points through
// `theCompositionRootPointsTheLeg`. `followATransfer` takes the move's target as the case's own
// expectation, and it refuses a target the core announced in `reconnect_due` as another server.
// A case that points the leg itself has no way to check that.
//
// The exemptions are the cases about warming rather than following. They deliver a body's join
// to the leg the lane is on, and they stand in for the server, not for the service. They are
// not exempt from the rule. They call the same wrapper, so a reader sees who sends the frames.
//
// Seam: a source scan of every test/service/*.test.js with `callSpans`
// (test/support/source-scan.js), the reader the guards in this directory already share. A call
// on a comment line is not a call, because a case that explains the rule must not be the thing
// that fails it. That is the filter test/tooling/temp-root-teardown.test.js applies.
//
// These limits follow from the scan. A call whose second line is code inside a block comment is
// read as a call. A receiver written with a space before its method is not read as that
// receiver. A leg named otherwise is not read either, so `backend.setTarget(` in
// test/service/backend-body-record.test.js passes, and legitimately: that case's subject is the
// body a moved target names, and the leg is a real one rather than the rig (`#432`).
//
// What this rule does not catch, and the drive does: a case that calls
// `theCompositionRootPointsTheLeg` with a server the core never announced, and then warms the
// leg itself, builds a post-transfer state the lane cannot reach and passes every scan here.
// The drive refuses it. The two wrappers composed by hand do not. Closing that is a guard over
// state and not over spelling, which needs the rig to know which dial a case made.
//
// The refusal names the harness function that replaces the call, and a case below holds the
// harness to exporting each of them: a rule pointing at a function that does not exist is a
// rule nobody can follow.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { callSpans } from '../support/source-scan.js'
import * as harness from '../support/harness.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVICE_DIR = path.join(ROOT, 'test', 'service')

// Each name a service case may not call, beside the harness function it calls instead. A row is
// written as it appears in a source file, so the scan for a row is the scan the rule reads.
const BANNED = Object.freeze([
  { call: 'warmABody', instead: 'theBackendSendsItsJoin' },
  { call: 'backendLeg.setTarget', instead: 'theCompositionRootPointsTheLeg' }
])

// Every case in the area, read once, so a case cannot pass on a tree a later case changed.
const CASES = fs.readdirSync(SERVICE_DIR)
  .filter(name => name.endsWith('.test.js'))
  .sort()
  .map(name => ({ name, text: fs.readFileSync(path.join(SERVICE_DIR, name), 'utf8') }))

// The line a byte sits on, so a failure sends the reader to the call rather than to the file.
const lineOf = (lines, at) => {
  let seen = 0
  for (let i = 0; i < lines.length; i += 1) {
    seen += lines[i].length + 1
    if (seen > at) return i
  }
  return lines.length - 1
}

// A comment that names the call is not a call, and a sentence explaining this rule is a comment.
// The filter is a copy of the one test/tooling/temp-root-teardown.test.js and
// test/tooling/source-scan-home.test.js carry. They are all #862's to move to one home.
const isCode = line => !/^\s*(\/\/|\*|\/\*)/.test(line)

// The calls of one banned name in one source. Lifted out of the tree walk so a case can hand it
// a known call and prove the rule fires.
//
// A name with a receiver is read in two pieces: the method by `callSpans`, which matches a name
// and its parenthesis, and the receiver by the bytes in front of it. Scanning the dotted name
// whole would compile its dot as any character, and `backendLegXsetTarget(` is not the call
// this rule refuses.
function offendersIn (text, file = 'a case') {
  const lines = text.split('\n')
  const found = []
  for (const { call, instead } of BANNED) {
    const dot = call.lastIndexOf('.')
    const method = dot === -1 ? call : call.slice(dot + 1)
    const receiver = dot === -1 ? '' : call.slice(0, dot + 1)
    for (const site of callSpans(text, method)) {
      if (text.slice(site.at - receiver.length, site.at) !== receiver) continue
      const line = lineOf(lines, site.at)
      if (!isCode(lines[line])) continue
      found.push({ at: site.at, line: line + 1, call, instead, file })
    }
  }
  return found.sort((a, b) => a.at - b.at)
}

// The message is the product: it is what the next author acts on, and it names what the call
// stands in for rather than calling the call wrong.
const refusal = offenders =>
  'a case under test/service/ performs the mechanism it names, so it asserts a state the ' +
  'product builds for it (#1076). Reach the state through test/support/harness.js:\n  ' +
  offenders.map(o => o.file + ':' + o.line + ': ' + o.call + '( -> call ' + o.instead +
    ' there instead').join('\n  ')

// A rule that finds nothing reports no offenders, which is the same answer as a clean tree.
// Naming the cases and the count is what separates the two.
test('the rule read every case in test/service/', () => {
  assert.ok(CASES.length >= 25, 'the walk read ' + CASES.length + ' cases under test/service/, which is not the area')
  const named = ['claim-landing.test.js', 'body-lifecycle.test.js', 'monoplayer.test.js']
  for (const name of named) {
    assert.ok(CASES.some(entry => entry.name === name), 'the walk missed test/service/' + name)
  }
})

test('a case under test/service/ does not call the mechanism it names', () => {
  const offenders = CASES.flatMap(entry => offendersIn(entry.text, 'test/service/' + entry.name))
  assert.deepEqual(offenders.map(o => o.file + ':' + o.line + ' ' + o.call), [], refusal(offenders))
})

// The rule is not vacuous: handed a call, it answers with it, and it answers with the harness
// function that replaces it.
test('the rule reads a bare call, and the call it reads says what replaces it', () => {
  const called = "warmABody(backendLeg)\nrig.backendLeg.setTarget(MOVED)"
  const offenders = offendersIn(called, 'test/service/x.test.js')
  assert.deepEqual(offenders.map(o => o.line + ' ' + o.call),
    ['1 warmABody', '2 backendLeg.setTarget'],
    'both names are read, and each with the line it is on')
  const message = refusal(offenders)
  assert.match(message, /test\/service\/x\.test\.js:1: warmABody\( -> call theBackendSendsItsJoin/,
    'the message names the file, the line, the call, and what replaces it: ' + message)
  assert.match(message, /backendLeg\.setTarget\( -> call theCompositionRootPointsTheLeg/, message)
})

// A name that is not called is not a call: the scan matches the name and its parenthesis, so a
// sentence in prose about the rule is not the rule. A comment that spells the call is a
// comment too, so the case explaining this one does not fail it.
test('a case that names the mechanism without calling it is not refused', () => {
  assert.deepEqual(offendersIn('// the follow is warmABody plus a re-point, named here without a call'),
    [], 'a name with no call after it is prose, and prose is not what this rule refuses')
  assert.deepEqual(offendersIn('  // warmABody(backendLeg) is the fixture call this rule refuses'),
    [], 'a call spelled on a comment line is a sentence: the caller below it is what would fail')
  assert.deepEqual(offendersIn('  rig.backendLegOther.setTarget(MOVED)'),
    [], 'the receiver is read whole, so a leg with another name is not this leg')
})

// The replacement exists: a rule that sends the next author to a function nobody wrote is a rule
// that is already wrong.
test('the harness exports the function each banned call stands in for', () => {
  for (const { call, instead } of BANNED) {
    assert.equal(typeof harness[instead], 'function',
      call + ' is refused here, so test/support/harness.js must export ' + instead)
  }
  assert.equal(typeof harness.followATransfer, 'function',
    'a followed move is the state this rule is about, so the rig drives one')
})
