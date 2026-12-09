// The cases for test/support/counter-family.js (#1186), on a source and a doc written for the
// case. Two cases in test/observability/telemetry-doc.test.js read a counter family through this
// helper, and a reader that stopped reading a literal's own depth would go on passing both of
// them: the family is filtered by a prefix either way, so a key inside an object the literal
// carries would join the set and read as a counter.
//
// The shapes below are the two layouts a metrics literal is written in under src/ and the two
// columns a doc row writes: the Field column, which is a field, and the Meaning column, which is
// prose. Each is handed to the helper on purpose, so the answer is a fact about this file rather
// than about the tree. test/support/source-scan.js's own cases are one module over, in
// test/tooling/source-scan-shapes.test.js.
//
// What this does not read: the tree. No case here opens a file, and a guard that sweeps src/ or
// docs/ keeps its own case.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { counterFamily } from '../support/counter-family.js'

// A metrics literal in the layout src/service/monoplayer.js writes, with one family nested inside
// it: `resourcePacksNested` is a key of that object and not a counter of this literal.
const SERVICE = [
  'export function makeCore () {',
  '  const metrics = {',
  '    framesCached: 0,',
  '    resourcePacksHeld: 0,',
  '    resourcePacksOffered: 0,',
  '    resourcePackAcks: 0,',
  '    byName: {',
  '      resourcePacksNested: 0',
  '    }',
  '  }',
  '  return metrics',
  '}'
].join('\n')

// And the layout src/legs/live-front.js writes, where the whole literal is one line. A reader
// that keeps topLevelNames' one-field limit reads only its first name.
const FRONT = [
  'export function makeFront () {',
  "  const metrics = { clientboundSocketClosed: 0, clientboundMetaMissing: 0, allowed: 0 }",
  '  return metrics',
  '}'
].join('\n')

// The pack row: its first field spelled in full, its siblings as dots, and a name in the Meaning
// column, which is prose and not a field.
const PACK_ROW = '| `metrics.resourcePackAcks`'
const DOC = [
  '# Telemetry',
  '',
  '| Field | Kind | Meaning |',
  '|---|---|---|',
  '| `metrics.resourcePackAcks`, `.resourcePacksHeld`, `.resourcePacksOffered` | cumulative | Every pack the lane wrote, beside `resourcePacksResent`, which is a field of another row. |',
  '| `metrics.framesCached` | cumulative | Frames the cache holds. |',
  ''
].join('\n')

const packFamily = () => counterFamily({
  source: SERVICE,
  literal: 'const metrics = {',
  doc: DOC,
  row: PACK_ROW,
  group: 'metrics.',
  prefix: 'resourcePack',
  what: 'the metrics literal'
})

test('counterFamily reads a literal at its own depth, whatever layout it is written in', () => {
  const single = counterFamily({
    source: FRONT,
    literal: 'const metrics = {',
    doc: DOC,
    row: PACK_ROW,
    group: 'metrics.',
    prefix: 'clientbound',
    what: 'the one-line metrics literal'
  })
  assert.deepEqual(single.declared, ['clientboundMetaMissing', 'clientboundSocketClosed'],
    'a literal written on one line is read field by field, so the second name is not lost to its layout')

  const { declared } = packFamily()
  assert.deepEqual(declared, ['resourcePackAcks', 'resourcePacksHeld', 'resourcePacksOffered'],
    "a field at the literal's own depth is read, and a key inside the object the literal carries is " +
      'not one: a rewrite that lost that depth would read resourcePacksNested here')
})

test('counterFamily reads the row Field column, and a sibling dot is a field of the row above it', () => {
  const { named } = packFamily()
  assert.deepEqual(named, ['resourcePackAcks', 'resourcePacksHeld', 'resourcePacksOffered'],
    'the three the row states: the first spelled in full, and its siblings spelled as dots, which are ' +
      "the same row's fields")
  assert.equal(named.includes('resourcePacksResent'), false,
    'a name the Meaning column carries in backticks is prose, not a field, and a reader that swept the ' +
      'whole line would take it')
  assert.equal(named.includes('framesCached'), false,
    'and a row the prefix does not name is not in the family, so the prefix filters both sets')
})

// A row the page continued on a second line: documentedFields reads a line opening with `.field` as
// a field of the group above it, and that is how a row too long for one line is written.
const CONTINUED = [
  '| Field | Kind | Meaning |',
  '|---|---|---|',
  '| `metrics.resourcePackAcks`, `.resourcePacksHeld` | cumulative | The packs a lane answered. |',
  '| `.resourcePacksWithheld`, `.resourcePacksDropped` | cumulative | The rest of the family, on the line below. |',
  '| `metrics.framesCached` | cumulative | Frames the cache holds, which is another row. |',
  ''
].join('\n')

test('counterFamily reads a family the page continued on the line below its row', () => {
  const { declared, named } = counterFamily({
    source: SERVICE,
    literal: 'const metrics = {',
    doc: CONTINUED,
    row: PACK_ROW,
    group: 'metrics.',
    prefix: 'resourcePack',
    what: 'the metrics literal'
  })
  assert.deepEqual(named, ['resourcePackAcks', 'resourcePacksDropped', 'resourcePacksHeld', 'resourcePacksWithheld'],
    "the row's own fields and the fields of the line it continues, which is the same group")
  assert.deepEqual(declared, ['resourcePackAcks', 'resourcePacksHeld', 'resourcePacksOffered'],
    'and the literal side is unchanged by how the page lays its row out, so the two sets are read apart')
})

test('counterFamily answers both sets sorted, so a case compares the two with one deepEqual', () => {
  const { declared, named } = packFamily()
  assert.deepEqual(declared, [...declared].sort())
  assert.deepEqual(named, [...named].sort())
  assert.deepEqual(declared, named, 'the fixture states one family, and this reader reads one family of it')
})

test('counterFamily refuses a row the doc does not hold, and names it', () => {
  assert.throws(() => counterFamily({
    source: SERVICE,
    literal: 'const metrics = {',
    doc: DOC,
    row: '| `metrics.renamed`',
    group: 'metrics.',
    prefix: 'resourcePack',
    what: 'the metrics literal'
  }), /counter family: \| `metrics\.renamed` is not a row of the doc/,
  'a row the doc renamed is a throw that names the row, not an empty family that compares equal to nothing')
})

test('counterFamily answers an empty family rather than a guess when the prefix names nothing', () => {
  const none = counterFamily({
    source: SERVICE,
    literal: 'const metrics = {',
    doc: DOC,
    row: PACK_ROW,
    group: 'metrics.',
    prefix: 'nothingNamed',
    what: 'the metrics literal'
  })
  assert.deepEqual([none.declared, none.named], [[], []],
    'a prefix neither side names is two empty sets: the case that asked for it asserts the length it expects')
})
