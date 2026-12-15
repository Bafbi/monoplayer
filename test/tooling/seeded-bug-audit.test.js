// tools/seeded-bug-audit.mjs is a manual proof that the suite can fail. It applies
// one named mutation at a time to a temporary copy of the tree and runs the test
// expected to catch it. This file covers the mutation application and the report
// shape, not the real mutations' verdicts. A fixture tree keeps the unit test
// small. The tool itself runs by hand to report the run's results.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { tempRoot } from '../support/temp.js'
import { MUTATIONS, applyMutation, audit, formatReport } from '../../tools/seeded-bug-audit.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// One fixture tree for the verdict cases: src/sample.js exports value, and the
// given test file is what the audit runs against it.
function makeFixture (prefix, testFile, testLines) {
  const root = path.join(tempRoot(prefix), 'fixture')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'test'), { recursive: true })
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  const source = 'export const value = 1\n'
  fs.writeFileSync(path.join(root, 'src', 'sample.js'), source)
  fs.writeFileSync(path.join(root, 'test', testFile), testLines.join('\n'))
  return { root, source }
}

test('seeded-bug audit: names mutations covering the required bug classes', () => {
  assert.ok(MUTATIONS.length >= 3, 'the audit needs at least three named mutations')
  const ids = MUTATIONS.map(mutation => mutation.id)
  assert.equal(new Set(ids).size, ids.length, 'every mutation has its own id: ' + ids.join(', '))
  assert.deepEqual(
    [...new Set(MUTATIONS.map(mutation => mutation.bugClass))].sort(),
    ['cache ownership', 'delivery reporting', 'lifecycle disposal'],
    'the audit covers the required service bug classes'
  )

  for (const mutation of MUTATIONS) {
    assert.equal(typeof mutation.id, 'string')
    assert.ok(mutation.id.length > 0)
    assert.equal(typeof mutation.bugClass, 'string')
    assert.ok(mutation.bugClass.length > 0, mutation.id + ' names its bug class')
    assert.match(mutation.expectedTest, /^test\/.+\.test\.js$/, mutation.id + ' names its test file')
    const testSource = fs.readFileSync(path.join(ROOT, mutation.expectedTest), 'utf8')
    assert.ok(testSource.includes(mutation.expectedTestName),
      mutation.id + ' names a test that exists: ' + mutation.expectedTestName)
    const source = fs.readFileSync(path.join(ROOT, mutation.file), 'utf8')
    assert.equal(source.split(mutation.find).length - 1, 1,
      mutation.id + ' applies to exactly one place in ' + mutation.file)
  }
})

test('seeded-bug audit: applies a mutation only to a temporary copy', () => {
  const spec = MUTATIONS[0]
  const sourceFile = path.join(ROOT, spec.file)
  const before = fs.readFileSync(sourceFile, 'utf8')

  const space = tempRoot('monoplayer-seeded-mutation-')
  const workspace = path.join(space, 'copy')
  const target = path.join(workspace, spec.file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(sourceFile, target)

  applyMutation(spec, workspace)
  const after = fs.readFileSync(target, 'utf8')
  assert.notEqual(after, before, 'the temporary copy changed')
  assert.ok(after.includes(spec.replace), 'the replacement is in the copy')
  assert.equal(after.split(spec.find).length - 1, 0, 'the original line is gone from the copy')
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), before, 'the working tree is untouched')
  assert.throws(() => applyMutation(spec, ROOT), /working tree/,
    'the repository root is refused')

  assert.throws(() => applyMutation(spec, workspace), /not found|once/,
    'a second application refuses the already-mutated copy')
  assert.throws(() => applyMutation({ ...spec, file: '../escape.js' }, workspace), /outside/,
    'a mutation path outside the workspace is refused')
  assert.throws(() => applyMutation({ ...spec, find: 'const ' }, workspace), /once/,
    'a pattern that matches more than once is refused')
})

test('seeded-bug audit: refuses a symlink that resolves outside the workspace', () => {
  const space = tempRoot('monoplayer-seeded-symlink-')
  const outside = path.join(space, 'outside.js')
  const source = 'export const value = 1\n'
  fs.writeFileSync(outside, source)
  const workspace = path.join(space, 'workspace')
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true })
  fs.symlinkSync(outside, path.join(workspace, 'src', 'sample.js'))

  const spec = {
    id: 'linked-source',
    bugClass: 'fixture mutation',
    expectedTest: 'test/sample.test.js',
    expectedTestName: 'value is one',
    file: 'src/sample.js',
    find: 'export const value = 1',
    replace: 'export const value = 2'
  }
  assert.throws(() => applyMutation(spec, workspace), /outside the workspace/,
    'a symlink resolving outside the workspace is refused')
  assert.equal(fs.readFileSync(outside, 'utf8'), source,
    'the source outside the workspace is unchanged')
})

test('seeded-bug audit: reports killed, survived, and invalid with the report shape', () => {
  const { root, source: sampleSource } = makeFixture('monoplayer-seeded-report-', 'sample.test.js', [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value } from '../src/sample.js'",
    "test('value is one', () => { assert.equal(value, 1) })",
    ''
  ])

  const base = {
    bugClass: 'fixture mutation',
    expectedTest: 'test/sample.test.js',
    expectedTestName: 'value is one',
    file: 'src/sample.js'
  }
  const mutations = [
    { ...base, id: 'kill-value', find: 'export const value = 1', replace: 'export const value = 2' },
    { ...base, id: 'survive-value', find: 'export const value = 1', replace: 'export const value = 1 // still one' },
    { ...base, id: 'missing-marker', find: 'export const value = 99', replace: 'export const value = 2' }
  ]

  const report = audit({ root, mutations })
  assert.equal(report.root, root)
  assert.deepEqual(report.results.map(result => result.id), ['kill-value', 'survive-value', 'missing-marker'])
  assert.deepEqual(report.results.map(result => result.status), ['killed', 'survived', 'invalid'])
  for (const result of report.results) {
    assert.deepEqual(Object.keys(result).sort(),
      ['bugClass', 'detail', 'expectedTest', 'expectedTestName', 'id', 'status'].sort())
    assert.equal(result.bugClass, 'fixture mutation')
    assert.equal(result.expectedTest, 'test/sample.test.js')
    assert.equal(result.expectedTestName, 'value is one')
  }
  assert.match(report.results[2].detail, /not found|once/, 'the invalid row says why it could not apply')
  assert.equal(fs.readFileSync(path.join(root, 'src', 'sample.js'), 'utf8'), sampleSource,
    'the fixture source tree was never edited')

  const text = formatReport(report)
  assert.match(text, /killed\s+kill-value/)
  assert.match(text, /survived\s+survive-value/)
  assert.match(text, /invalid\s+missing-marker/)
})

test('seeded-bug audit: reports a timed-out test as invalid', () => {
  const { root } = makeFixture('monoplayer-seeded-timeout-', 'slow.test.js', [
    "import { test } from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { value } from '../src/sample.js'",
    "test('slow case', async () => {",
    '  await new Promise(resolve => setTimeout(resolve, 500))',
    '  assert.equal(value, 1)',
    '})',
    ''
  ])

  const mutation = {
    id: 'slow-case',
    bugClass: 'fixture mutation',
    expectedTest: 'test/slow.test.js',
    expectedTestName: 'slow case',
    file: 'src/sample.js',
    find: 'export const value = 1',
    replace: 'export const value = 2'
  }
  const report = audit({ root, mutations: [mutation], timeoutMs: 50 })
  assert.equal(report.results[0].status, 'invalid')
  assert.match(report.results[0].detail, /timed out/)
})
