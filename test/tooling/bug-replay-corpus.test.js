// The bug-replay corpus contract. This test reads the index under test/support.
// It checks each entry's required fields and the unit rung this slice runs at.
// It checks that the root-cause class is one this slice declares.
// It checks that the referenced test file exists and holds the named case.
// An incomplete entry or a missing case fails the gate.
//
// The gate runs offline, and CI checks out a shallow clone. The contract
// therefore checks shape and the tree's test files. The author verified each
// fix commit and the parent-failure evidence. The pull request records that
// evidence.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { testTitles } from '../support/source-scan.js'
import { loadLadder } from '../../src/ladder/next-rung.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const INDEX_PATH = path.join(ROOT, 'test/support/bug-replay-corpus.json')
const REQUIRED_FIELDS = ['fixCommit', 'rootCause', 'rung', 'testFile', 'testName', 'input', 'observable']
// The root-cause classes the architecture review named for this first slice.
const ROOT_CAUSES = new Set([
  'cache ownership',
  'move ownership',
  'delivery reporting',
  'lifecycle ordering'
])
// Every case in this first slice runs in the unit rung, the cheapest rung that
// can see its bug. A case that needs a real server is outside the slice. The
// rung names come from the testing ladder, so the corpus index cannot invent a
// rung of its own.
const RUNGS = new Set(loadLadder().map(rung => rung.label))
const UNIT_RUNG = 'unit'
const SHA = /^[0-9a-f]{40}$/

function readCorpus () {
  return JSON.parse(fs.readFileSync(INDEX_PATH, 'utf8'))
}

function entryProblems (entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return ['entry is not an object']
  const problems = []
  for (const field of REQUIRED_FIELDS) {
    if (typeof entry[field] !== 'string' || entry[field].trim() === '') {
      problems.push(`missing or empty ${field}`)
    }
  }
  if (problems.length > 0) return problems
  if (!SHA.test(entry.fixCommit)) problems.push(`fixCommit ${entry.fixCommit} is not a full lowercase commit hash`)
  if (!ROOT_CAUSES.has(entry.rootCause)) problems.push(`unknown root-cause class ${entry.rootCause}`)
  if (!RUNGS.has(entry.rung)) problems.push(`unknown rung ${entry.rung}`)
  else if (entry.rung !== UNIT_RUNG) problems.push(`rung ${entry.rung} is not the unit rung this slice adds`)
  if (!entry.testFile.startsWith('test/') || !entry.testFile.endsWith('.test.js')) {
    problems.push(`testFile ${entry.testFile} is not a .test.js file under test/`)
  }
  const filePath = path.join(ROOT, entry.testFile)
  if (!fs.existsSync(filePath)) {
    problems.push(`test file ${entry.testFile} does not exist`)
  } else if (!testTitles(fs.readFileSync(filePath, 'utf8')).includes(entry.testName)) {
    problems.push(`test file ${entry.testFile} does not hold test ${entry.testName}`)
  }
  return problems
}

test('the bug-replay corpus holds at least ten complete entries', () => {
  const entries = readCorpus()
  assert.equal(Array.isArray(entries), true, 'the index is an array')
  assert.ok(entries.length >= 10, `expected at least ten entries, found ${entries.length}`)
  for (const [index, entry] of entries.entries()) {
    const problems = entryProblems(entry)
    assert.deepEqual(problems, [], `entry ${index} (${entry?.fixCommit ?? 'unknown'}): ${problems.join('; ')}`)
  }
})

test('the bug-replay corpus names one asserting case per fix commit', () => {
  const entries = readCorpus()
  const commits = entries.map(entry => entry.fixCommit)
  assert.equal(new Set(commits).size, commits.length, 'each fix commit has one corpus entry')
  const cases = entries.map(entry => `${entry.testFile}::${entry.testName}`)
  assert.equal(new Set(cases).size, cases.length, 'each corpus entry points at its own test case')
})

test('the contract rejects an incomplete entry and a missing referenced test', () => {
  const [entry] = readCorpus()
  assert.deepEqual(entryProblems({ ...entry, observable: '' }), ['missing or empty observable'], 'an incomplete entry is rejected')
  assert.match(entryProblems({ ...entry, testName: 'a title the file does not hold' }).join(' '), /does not hold test/, 'a missing test title is rejected')
  assert.match(entryProblems({ ...entry, testFile: 'test/core/missing-corpus-test.test.js' }).join(' '), /does not exist/, 'a missing test file is rejected')
  assert.match(entryProblems({ ...entry, fixCommit: 'not-a-commit' }).join(' '), /not a full lowercase commit hash/, 'a malformed commit is rejected')
  assert.match(entryProblems({ ...entry, rootCause: 'an invented class' }).join(' '), /unknown root-cause class/, 'an unknown root-cause class is rejected')
  assert.match(entryProblems({ ...entry, rung: 'not-a-rung' }).join(' '), /unknown rung/, 'a rung the ladder does not name is rejected')
  assert.match(entryProblems({ ...entry, rung: 'loopback' }).join(' '), /not the unit rung this slice adds/, 'a rung outside this slice is rejected')
  assert.equal(RUNGS.has(UNIT_RUNG), true, 'the ladder names the unit rung this slice uses')
})
