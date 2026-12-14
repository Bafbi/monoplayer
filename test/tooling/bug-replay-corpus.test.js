// The bug-replay corpus contract. This test reads the index under test/support.
// It checks each entry's required fields and the unit rung this slice runs at.
// It checks that the root-cause class is one this slice declares.
// It checks that the unit rung runs the referenced test file and its named case.
// It rejects a skipped case, a nested file, and a file outside the rung.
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

import { readMiseTasks } from './mise-toml.js'
import { tempRoot } from '../support/temp.js'
import { callSpans, testTitles } from '../support/source-scan.js'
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

function unitTestDirs () {
  const rung = loadLadder().find(item => item.label === UNIT_RUNG)
  if (!rung) throw new Error('the testing ladder names no unit rung')
  const tasks = readMiseTasks()
  const dirs = new Set()
  for (const name of rung.tasks) {
    const body = tasks.get(name)?.body ?? ''
    for (const match of body.matchAll(/test\/\{([^}]+)\}\/\*\.test\.js/g)) {
      for (const dir of match[1].split(',')) dirs.add(dir.trim())
    }
  }
  if (dirs.size === 0) throw new Error('the unit rung names no test directory glob')
  return dirs
}

const UNIT_DIRS = unitTestDirs()

function testFileProblems (testFile) {
  const match = testFile.match(/^test\/([^/]+)\/([^/]+\.test\.js)$/)
  if (!match) return [`testFile ${testFile} is not a .test.js file directly under a test directory`]
  if (!UNIT_DIRS.has(match[1])) return [`testFile ${testFile} is outside the unit rung's directories`]
  return []
}

// The executable test calls a source file declares, with whether their options
// skip them. testTitles already reads the title literals; this reads the options
// beside them through the shared call reader.
function caseCalls (source) {
  const calls = []
  for (const name of ['test', 'it']) {
    for (const call of callSpans(source, name)) {
      const [title] = testTitles(`test(${call.args[0]})`)
      if (title === undefined) continue
      const options = call.args[1]?.trim() ?? ''
      const skipped = /^\{/.test(options) && /\b(?:skip|todo)\s*:\s*(?!\s*(?:false|null|undefined|0)\b)/.test(options)
      calls.push({ title, skipped })
    }
  }
  return calls
}

function caseProblems (source, testName) {
  if (!testTitles(source).includes(testName)) return [`does not hold test ${testName}`]
  const calls = caseCalls(source).filter(call => call.title === testName)
  if (calls.length === 0) return [`does not expose an executable test call for ${testName}`]
  if (calls.every(call => call.skipped)) return [`test ${testName} is skipped`]
  return []
}

function entryProblems (entry, { root = ROOT } = {}) {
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
  problems.push(...testFileProblems(entry.testFile))
  const filePath = path.join(root, entry.testFile)
  if (!fs.existsSync(filePath)) {
    problems.push(`test file ${entry.testFile} does not exist`)
  } else {
    problems.push(...caseProblems(fs.readFileSync(filePath, 'utf8'), entry.testName))
  }
  return problems
}

test('the bug-replay corpus holds at least ten complete entries', () => {
  const entries = readCorpus()
  assert.equal(Array.isArray(entries), true, 'the index is an array')
  assert.ok(entries.length >= 10, `expected at least ten entries, found ${entries.length}`)
  assert.ok(UNIT_DIRS.size > 0, 'the unit rung names the test directories it runs')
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

test('the contract rejects a skipped case and a case the unit rung does not run', () => {
  const [entry] = readCorpus()
  const root = tempRoot('monoplayer-corpus-fixture-')
  const write = (relative, source) => {
    const file = path.join(root, relative)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, source)
  }
  write('test/core/skipped-option.test.js', "test('a skipped option case', { skip: true }, () => {})\n")
  write('test/core/skipped-modifier.test.js', "test.skip('a skipped modifier case', () => {})\n")
  write('test/spike/outside.test.js', "test('an outside case', () => {})\n")
  write('test/core/nested/nested.test.js', "test('a nested case', () => {})\n")

  const skippedOption = { ...entry, testFile: 'test/core/skipped-option.test.js', testName: 'a skipped option case' }
  assert.match(entryProblems(skippedOption, { root }).join(' '), /is skipped/, 'a test with skip: true is rejected')
  const skippedModifier = { ...entry, testFile: 'test/core/skipped-modifier.test.js', testName: 'a skipped modifier case' }
  assert.match(entryProblems(skippedModifier, { root }).join(' '), /does not hold test/, 'test.skip is rejected as not an executable case')
  const outside = { ...entry, testFile: 'test/spike/outside.test.js', testName: 'an outside case' }
  assert.match(entryProblems(outside, { root }).join(' '), /outside the unit rung/, 'a test/spike case is rejected')
  const nested = { ...entry, testFile: 'test/core/nested/nested.test.js', testName: 'a nested case' }
  assert.match(entryProblems(nested, { root }).join(' '), /not a .test.js file directly under/, 'a nested case is rejected')
  assert.deepEqual(caseProblems("test('a running case', () => {})", 'a running case'), [], 'a non-skipped case passes')
  assert.deepEqual(caseProblems("test('a running case', { skip: false }, () => {})", 'a running case'), [], 'skip: false still runs')
})
