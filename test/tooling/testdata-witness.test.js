// The cases for test/tooling/testdata-witness.js (#992). That file's header carries why the guard
// exists, which verifier each lane's document goes to, and why an absent witness is not a refusal;
// what is here is what a case adds.
//
// The reds are fixtures in a temp root, never testdata/: that directory holds verdict pages and
// evidence, and a test must not edit them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempRoot } from '../support/temp.js'
import { checkTestdata } from './testdata-witness.js'
import { OPERATOR_STEPS, WITNESS_COMMIT, WITNESS_LANE } from '../../src/driver/dev-proof.js'
import { UNMODDED_STEPS, UNMODDED_WITNESS_FILE, UNMODDED_WITNESS_LANE } from '../../src/driver/checks.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TESTDATA = path.join(ROOT, 'testdata')

// The file names come from the two modules that write them, so a rename reaches this file too.
const DEV_FILE = path.posix.basename(WITNESS_COMMIT)

// A person's record of a finished dev-lane run: one row per step, seen, with evidence.
const devWitness = (over = {}) => ({
  lane: WITNESS_LANE,
  completed: true,
  frames: { passed: true },
  steps: OPERATOR_STEPS.map((step, at) => ({
    id: step.id,
    claim: step.claim,
    state: 'seen',
    evidence: 'saw it on client ' + (at % 2 === 0 ? 'one' : 'two')
  })),
  ...over
})

// A person's record of a finished G0 pass: every step ok, and the lane it was walked against.
const g0Witness = (over = {}) => ({
  lane: UNMODDED_WITNESS_LANE,
  gateLane: 'monoplayer-gate-fixture',
  generatedAt: '2026-01-01T00:00:00.000Z',
  completed: true,
  steps: UNMODDED_STEPS.map(step => ({ id: step.id, claim: step.claim, state: 'ok', evidence: 'saw it' })),
  ...over
})

// The document the writer emits before anybody has looked: every row pending, the placeholder
// where the evidence goes, and the flag unset.
const unfinished = document => ({
  ...document,
  completed: false,
  steps: document.steps.map(step => ({ ...step, state: 'pending', evidence: '[MANUAL: what you saw]' }))
})

const space = () => tempRoot('monoplayer-witness-guard-')

// A fixture document at a path inside the root, so a case can put one in a subdirectory too.
function wrote (dir, name, document) {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(document, null, 2))
  return file
}

const one = result => {
  assert.equal(result.refusals.length, 1, 'one refusal, and it says: ' + result.refusals.join(' | '))
  return result.refusals[0]
}

test('a finished dev-lane witness verifies', () => {
  const dir = space()
  wrote(dir, DEV_FILE, devWitness())

  const result = checkTestdata(dir)
  assert.deepEqual(result.refusals, [], 'a finished witness is not refused')
  assert.equal(result.checked, 1, 'the scan found the one witness in the tree')
})

test('a finished G0 witness verifies, through its own lane\'s rule', () => {
  const dir = space()
  wrote(dir, UNMODDED_WITNESS_FILE, g0Witness())

  const result = checkTestdata(dir)
  assert.deepEqual(result.refusals, [])
  assert.equal(result.checked, 1)
})

test('a witness whose rows are still pending is refused, naming the file and the rows', () => {
  const dir = space()
  wrote(dir, DEV_FILE, unfinished(devWitness()))

  const result = checkTestdata(dir)
  assert.equal(result.ok, false, 'a refusal is not a pass')
  const refusal = one(result)
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')), 'the file to open: ' + refusal)
  assert.match(refusal, /still pending/, 'what is wrong: ' + refusal)
  // The rows are named in the operator's own words, by the verifier that reads them: a dev-lane row
  // is the step's claim and a G0 row is its id, and neither spelling is restated here.
  assert.ok(refusal.includes(OPERATOR_STEPS[0].claim), 'the rows that are not recorded: ' + refusal)
})

test('a G0 witness whose rows are still pending is refused, naming the rows by id', () => {
  const dir = space()
  wrote(dir, UNMODDED_WITNESS_FILE, unfinished(g0Witness()))

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(UNMODDED_WITNESS_FILE.replace(/\./g, '\\.')))
  assert.match(refusal, /still pending/)
  assert.ok(refusal.includes('\`' + UNMODDED_STEPS[0].id + '\`'), 'the rows that are not recorded: ' + refusal)
})

test('a witness whose rows are recorded and whose flag is unset is refused, naming the flag', () => {
  const dir = space()
  wrote(dir, DEV_FILE, devWitness({ completed: false }))

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')))
  // The verifier's own sentence for the flag, not a phrase this guard writes for every refusal.
  assert.match(refusal, /not marked completed/, 'the flag to set: ' + refusal)
})

test('the refusal says which side to edit: the file in the tree, or the step that committed it', () => {
  const dir = space()
  wrote(dir, DEV_FILE, unfinished(devWitness()))

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, /delete this file/, 'the side that gives the claim up: ' + refusal)
  assert.match(refusal, /copy it here again/, 'and the side that finishes the run\'s own copy: ' + refusal)
})

test('a G0 witness with no lane is refused, by the binding #939 already enforces', () => {
  const dir = space()
  wrote(dir, UNMODDED_WITNESS_FILE, g0Witness({ gateLane: undefined }))

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, /names no lane/, 'the binding is the verifier\'s, not a second copy: ' + refusal)
})

test('a witness filed under the other lane\'s name is refused, naming both lanes', () => {
  const dir = space()
  wrote(dir, DEV_FILE, g0Witness())

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')))
  // The guard's own clause, not a phrase the dev verifier would also say: read alone, the verifier
  // refuses on the lane the document names and never mentions the file name that sent it there.
  assert.match(refusal, /its file name puts it in lane "dev-two-client"/, 'the lane its file name puts it in: ' + refusal)
  assert.match(refusal, /names lane "unmodded"/, 'the lane the document names: ' + refusal)
})

test('a dev-lane witness filed at the G0 name is refused too, naming both lanes', () => {
  const dir = space()
  wrote(dir, UNMODDED_WITNESS_FILE, devWitness())

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(UNMODDED_WITNESS_FILE.replace(/\./g, '\\.')))
  assert.match(refusal, new RegExp('its file name puts it in lane "' + UNMODDED_WITNESS_LANE), refusal)
  assert.match(refusal, /names lane "dev-two-client"/, 'the lane the document names: ' + refusal)
})

test('a recorded step that still carries the placeholder is refused, naming the rows', () => {
  const dir = space()
  const document = devWitness()
  wrote(dir, DEV_FILE, {
    ...document,
    steps: document.steps.map(step => ({ ...step, evidence: '[MANUAL: what you saw]' }))
  })

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, /carries no evidence/, 'the rule the placeholder trips, not the pending one: ' + refusal)
  assert.ok(refusal.includes(OPERATOR_STEPS[0].claim), 'the rows it is still owed for: ' + refusal)
})

test('a witness file no lane claims is refused, naming the two this repo writes', () => {
  const dir = space()
  wrote(dir, 'mystery-witness.json', devWitness())

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, /mystery-witness\.json/)
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')), 'one name it could have: ' + refusal)
  assert.match(refusal, new RegExp(UNMODDED_WITNESS_FILE.replace(/\./g, '\\.')), 'the other: ' + refusal)
})

test('a witness file that is not JSON is refused, naming the file', () => {
  const dir = space()
  fs.writeFileSync(path.join(dir, DEV_FILE), '{ "lane": "dev-two-client", "steps": [')

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')))
  assert.match(refusal, /is not JSON/, 'what the file holds: ' + refusal)
})

test('a witness file that parses and is not a document is refused, naming the file', () => {
  const dir = space()
  // A list is the shape JSON gives back for a truncated document that happened to close.
  fs.writeFileSync(path.join(dir, DEV_FILE), '[]')

  const refusal = one(checkTestdata(dir))
  assert.match(refusal, new RegExp(DEV_FILE.replace(/\./g, '\\.')))
  assert.match(refusal, /is not a witness document/, 'what the file holds: ' + refusal)
})

test('a witness in a subdirectory is found too', () => {
  const dir = space()
  wrote(dir, path.join('nested', DEV_FILE), unfinished(devWitness()))

  const result = checkTestdata(dir)
  assert.equal(result.checked, 1, 'the scan is recursive, so a witness filed lower is covered')
  assert.match(one(result), /still pending/)
})

test('a tree with no witness passes, and the case says so rather than reading an empty list', () => {
  const dir = space()
  // Two files the scan must read past: the record shape it is not about, and a run's own report,
  // which .gitignore keeps out of the tree and which is not a witness either. That the scan would
  // find a witness at all is the subdirectory case' claim, not this one's.
  fs.writeFileSync(path.join(dir, 'skin-verdict.md'), '# a page, not a witness\n')
  fs.writeFileSync(path.join(dir, 'driver-summary.json'), '{}\n')

  const result = checkTestdata(dir)
  assert.equal(result.checked, 0, 'the tree holds 0 witnesses, which is the state of a fresh clone')
  assert.deepEqual(result.files, [], 'and the scan read both files above and counted neither')
  assert.deepEqual(result.refusals, [], 'and nothing is refused for it')
  assert.equal(result.ok, true, 'a tree with no witness is not a failing tree')
  assert.equal(result.dir, dir, 'the scan read the directory the case made, not a default')
})

test('the real tree passes, and the case names how many witnesses it read', () => {
  const result = checkTestdata(TESTDATA)
  assert.equal(result.dir, TESTDATA)
  assert.deepEqual(result.refusals, [],
    'testdata/ holds a witness that is not finished: ' + result.refusals.join(' | '))
  assert.equal(result.checked, result.files.length, 'the scan reports the witnesses it read: ' + result.checked)
  // The directory is the real one: a record guard one file over has pages to read, and a scan of a
  // path that does not exist throws instead of answering with nothing. The page named is the one
  // `testdata/` keeps for good, so a fold of the run pages cannot make this case about the fold.
  assert.ok(fs.readdirSync(TESTDATA).includes('skin-verdict.md'), 'the scan read testdata/ itself')
  assert.equal(result.checked, fs.readdirSync(TESTDATA, { recursive: true })
    .filter(name => String(name).endsWith('-witness.json')).length, 'and every witness in it')
})
