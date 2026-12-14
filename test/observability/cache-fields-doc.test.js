// #1231: every field of the state cache's metrics literal is either published or declared
// internal, and the answer lives in a list in src/core/state-cache.js.
//
// The cache is the one literal in src/ whose fields a `bodies[]` row read by name: the
// heartbeat's row is built field by field (src/service/start-live.js, `sampleBodies`), and
// the ladder's `cacheStats` line copied the same names beside it (src/service/readiness.js).
// docs/telemetry.md states them as `bodies[]` rows, and src/panel/activity.js lists them in
// `BODIES`. Nothing walked the literal, so a counter could be written, read by its own
// case, and removed once somebody noticed, which is what happened to #1218's
// `playedReasons`.
//
// The answer is #1231's second: only named fields cross into `bodies[]`, with one list as
// the home. `CACHE_FIELDS` is that list, `CACHE_INTERNAL` is the rest with the reason each
// stays inside, and both readers copy through `CACHE_FIELDS` so neither can name a field
// the list does not. The first answer, a page row per literal field, would document
// counters no surface publishes: the page's `bodies[]` rows are what an operator reads,
// and a field nobody publishes should not need a row there.
//
// The cases below hold the pair to the literal, the published half to the page, and the
// pair to the readers. What they do not read: whether a row's reason is true, and the
// `bodies[]` fields that do not come from the literal (`body`, `active`, `warm`, `frames`,
// `chunkBytes`, `claimMs`, which src/service/start-live.js computes). The panel's `BODIES`
// is held to the page by test/panel/groups.test.js, and the heartbeat's row to the page by
// test/service/heartbeat-groups.test.js, so neither is copied here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CACHE_FIELDS, CACHE_INTERNAL } from '../../src/core/state-cache.js'
import { cacheStatsLine } from '../../src/service/readiness.js'
import { sampleHeartbeatGroups } from '../../src/service/start-live.js'
import { literalNames } from '../support/source-scan.js'
import { documentedFields } from '../support/doc-fields.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CACHE = 'src/core/state-cache.js'
const CACHE_TEXT = fs.readFileSync(path.join(ROOT, CACHE), 'utf8')
const TELEMETRY = fs.readFileSync(path.join(ROOT, 'docs', 'telemetry.md'), 'utf8')

// The literal at its own depth (#1186's reader): a field inside `overflows` or `evictions`
// is a key of that map, not a field of the record, and this case is about the record.
const literalFields = () => literalNames(CACHE_TEXT, 'const metrics = {', 'the metrics object in ' + CACHE)

// One name, one sentence. A message about one field reads as a sentence and not as a list.
const one = (list, single, many) => (list.length === 1 ? single : many)

test('#1231 every field of the cache metrics literal is published or declared internal', () => {
  const fields = literalFields()
  const published = [...CACHE_FIELDS]
  const internal = [...CACHE_INTERNAL.keys()]

  assert.ok(fields.length > 0, CACHE + ' declares its counters in the metrics literal')
  assert.ok(published.length > 0, 'CACHE_FIELDS names the fields a body\'s row publishes')
  assert.deepEqual(published.filter(name => internal.includes(name)), [],
    'CACHE_FIELDS and CACHE_INTERNAL name the same field: a field is published or it is not')

  // A counter nothing decides about is the #1218 defect: it is written, read by its own
  // case, and invisible to every reader. The direction that fails a new field.
  const undecided = fields.filter(name => !published.includes(name) && !internal.includes(name))
  assert.deepEqual(undecided, [],
    CACHE + ' declares ' + undecided.join(', ') + ' in its metrics literal, and neither ' +
      'CACHE_FIELDS nor CACHE_INTERNAL says whether ' + one(undecided, 'it is', 'they are') +
      ' published: add ' + one(undecided, 'it', 'each') + ' to CACHE_FIELDS with the ' +
      'docs/telemetry.md `bodies[]` row that states it, or to CACHE_INTERNAL with the reason an ' +
      'operator never reads ' + one(undecided, 'it', 'them'))

  // And the other direction, so a declaration cannot outlive the field it names.
  const stale = [...published, ...internal].filter(name => !fields.includes(name))
  assert.deepEqual(stale, [],
    'this case declares ' + stale.join(', ') + ' and ' + CACHE + '\'s metrics literal no longer ' +
      'holds ' + one(stale, 'it', 'them') + ': delete ' + one(stale, 'the name', 'the names') +
      ' from CACHE_FIELDS or CACHE_INTERNAL, or restore the counter')

  // An internal field with no reason is a field somebody left out of the page on purpose
  // and did not write down, which is the decision CACHE_INTERNAL exists to carry.
  const unreasoned = [...CACHE_INTERNAL].filter(([, reason]) => typeof reason !== 'string' || reason.length === 0)
    .map(([name]) => name)
  assert.deepEqual(unreasoned, [],
    'CACHE_INTERNAL names ' + unreasoned.join(', ') + ' and gives no reason ' +
      one(unreasoned, 'it is', 'they are') + ' kept off the page: say why no operator reads ' +
      one(unreasoned, 'it', 'them'))

  // A counter no write raises is a number that always reads 0. The reader is proved on a
  // field this file can see written first, so a silence below is a fact about the literal
  // and not a scan that stopped matching (#1164's shape).
  const raised = name => new RegExp('metrics\\.' + name + '\\b').test(CACHE_TEXT)
  assert.ok(raised('framesCached'),
    'the reader finds the write of a counter this file can see, so a name it reports as ' +
      'unraised is one nothing raises rather than one this scan missed')
  const unraised = fields.filter(name => !raised(name))
  assert.deepEqual(unraised, [],
    CACHE + ' declares ' + unraised.join(', ') + ' and no write raises ' + one(unraised, 'it', 'them') +
      ': delete the counter, or count the write it names')
})

test('#1231 every published field has a bodies[] row, and the page states no internal one', () => {
  const page = documentedFields(TELEMETRY, 'bodies[].')
  assert.ok(page.length > 0, 'docs/telemetry.md documents the heartbeat\'s bodies[] group as a table')

  const missing = [...CACHE_FIELDS].filter(name => !page.includes(name))
  assert.deepEqual(missing, [],
    CACHE + ' publishes ' + missing.join(', ') + ' on a body\'s row, and docs/telemetry.md\'s ' +
      'bodies[] table names none of ' + one(missing, 'it', 'them') + ': add ' +
      one(missing, 'a row', 'a row each') + ' saying what it counts')

  // A page row named after a cache counter the list does not publish is a reader sent to
  // a field CACHE_INTERNAL keeps off the page. The row to delete, or the field to publish.
  const fields = literalFields()
  const unpublished = page.filter(name => fields.includes(name) && !CACHE_FIELDS.includes(name))
  assert.deepEqual(unpublished, [],
    'docs/telemetry.md states bodies[].' + unpublished.join(', bodies[].') + ', and ' + CACHE +
      ' holds ' + one(unpublished, 'that counter', 'those counters') + ' outside CACHE_FIELDS: ' +
      'delete the row, or publish ' + one(unpublished, 'the field', 'the fields') +
      ' and give the reason it left CACHE_INTERNAL')
})

test('#1231 the two readers carry every published field, and neither names one by hand', () => {
  // One distinct number per field, so a reader that copies the wrong name is a failure
  // here and not a value that happens to match. This is the claim the list exists for: a
  // field added to CACHE_FIELDS reaches the heartbeat and the ladder line without an edit
  // at either copy site.
  const metrics = Object.fromEntries([...CACHE_FIELDS].map((name, index) => [name, 4242 + index]))
  const stats = { warm: true, sizes: {}, chunkBytes: 0, metrics }
  const cache = { stats: () => stats }
  const core = {
    cache,
    bodies: { stats: () => ({ bodies: ['slug'] }), get: body => (body === 'slug' ? cache : null) }
  }
  const [row] = sampleHeartbeatGroups({ core }).bodies
  const line = cacheStatsLine(stats, 12)

  assert.notEqual(row, undefined, 'the heartbeat samples one body row from the registry this case builds')
  for (const [index, name] of [...CACHE_FIELDS].entries()) {
    assert.equal(row[name], 4242 + index,
      'the heartbeat\'s body row carries ' + name + ' from CACHE_FIELDS, not by name')
    assert.equal(line[name], 4242 + index,
      'the ladder\'s cacheStats line carries ' + name + ' from CACHE_FIELDS, not by name')
  }
})
