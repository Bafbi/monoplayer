// #1015: every reason a refused claim landing can carry belongs to a fact, and the
// sentence a player reads is that fact. The failure this guards is the incident's:
// a lane limit told as "did not answer" about a server that had answered in 200 ms, which
// sends a player with a working server to debug the wrong machine.
//
// Seam: a source scan of the two modules that write the reasons, held against the map that
// chooses the sentence (src/core/picker.js, `CLAIM_LANDING_FAMILIES`). It reads names and
// no behaviour. It reads one direction: a reason the code writes and the map does not name
// fails here, and a map entry no scanned block writes today does not, because a reason can
// arrive from a helper those blocks call (`body_not_warm` comes from the warm wait, not from
// `connectClaimedBody`'s own body).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CLAIM_LANDING_FAMILIES } from '../../src/core/picker.js'
import { callSpans, functionBody, signatureSpan } from '../support/source-scan.js'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const SERVICE = fs.readFileSync(path.join(ROOT, 'src', 'service', 'monoplayer.js'), 'utf8')
const FRONT = fs.readFileSync(path.join(ROOT, 'src', 'legs', 'live-front.js'), 'utf8')

// The quoted words a piece of source writes, which is the vocabulary a reason is drawn
// from: a reason is a word, and a branch that picks between two writes two.
function wordsIn (text) {
  return [...text.matchAll(/'([a-z0-9_]+)'/g)].map(match => match[1])
}

// Every word written after a `reason:` in a block, which reads the plain field, the branch
// that picks one of two, and the answer a caller then passes on.
function reasonWords (body) {
  return [...body.matchAll(/reason: ([^\n]+)/g)].flatMap(match => wordsIn(match[1]))
}

// The reasons the dial answers with: that one function's `reason:` fields and the one
// word it binds to `reason`, because it is the function the front reads its answer from.
// #1120 added a third fault to the dial's answer, and it is chosen once and logged, so the
// binding is where the word is written.
function dialReasons () {
  const body = signatureSpan(SERVICE, '\n  async function connectClaimedBody (', 'connectClaimedBody').body
  return [
    ...reasonWords(body),
    ...[...body.matchAll(/const reason = ([^\n]+)/g)].flatMap(match => wordsIn(match[1])),
  ]
}

// The reasons the front hands the sentence: the third argument of every
// `restoreClaimedPicker` call, which is a word or an answer-and-fallback, and the answer
// `landClaimedBody` records for a landing that never reached the dial.
function frontReasons () {
  return [
    ...callSpans(FRONT, 'restoreClaimedPicker').flatMap(site => wordsIn(site.args[2] ?? '')),
    ...reasonWords(functionBody(FRONT, 'landClaimedBody'))
  ]
}

test('#1015 every reason a refused landing carries has a sentence family', () => {
  const written = new Set([...dialReasons(), ...frontReasons()])

  // The scan read the two modules, and the reasons this ticket is about are in what it
  // read: a guard that passes on an empty list is the defect these walks exist to catch.
  // `srv_unresolved` is written only on the `const reason` binding, so it is the row that
  // proves the second extraction shape still reads its subject.
  const read = ['connect_failed', 'no_target', 'session_busy', 'target_refused',
    'no_address', 'no_cached_configuration', 'body_unreachable', 'landing_threw',
    'srv_unresolved', 'custody_busy']
  const missing = read.filter(reason => !written.has(reason))
  assert.deepEqual(missing, [], 'the scan no longer reads these reasons, so it proves nothing about them: ' + missing.join(', '))

  const unnamed = [...written].filter(reason => CLAIM_LANDING_FAMILIES[reason] === undefined).sort()
  assert.deepEqual(unnamed, [],
    'these reasons reach the restore title with no family, so a player reads "did not answer" ' +
    'about a server that was never asked: ' + unnamed.join(', ') +
    '. Add each to CLAIM_LANDING_FAMILIES in src/core/picker.js.')
})
