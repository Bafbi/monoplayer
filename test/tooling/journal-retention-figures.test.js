// The journal's retention numbers, and where its hourly cost is measured (#1171).
//
// Two sentences stated how long the journal's byte budget lasts, and they disagreed by two
// orders of magnitude: deploy/manifests/deployment.yaml priced an hour at a measured 4.07
// MB/min, which is a session from before #217 dropped the entity stream, and docs/telemetry.md
// priced one at about two megabytes, which is the argument for that drop. No test read either,
// which is how both outlived the change that made them wrong: #1143 added the f2c records, one
// per channel, and the page's own "What it costs" now divides the same budget by that stream.
//
// The budget, the seal threshold, the age cap and the volume's limit are the manifest's numbers.
// The page restates them, so this file reads the restatement rather than trusting it: raise a
// bound in the deployment alone, and the sentence a reader plans capacity from is wrong.
//
// What an hour of frames costs is not a number this repo holds: it is the frames shard's own
// manifest, `bytes` over the hour it covers, printed by `node tools/journal.mjs manifest`. So the
// two surfaces state no rate of their own and point at it, and the cases below fail a rate in
// either place. That is AGENTS.md's rule, "Where a fact lives": a page that states a number a
// command can print is already wrong.
//
// What it does not catch: a per-hour figure in a unit neither stale sentence used, such as "244
// MiB an hour". A guard that forbade every number would forbid the measured session record the
// page carries as evidence, and one that parsed the arithmetic of every sentence would be a guard
// that lies about what it checked (test/tooling/product-core-map.test.js). The two shapes are the
// two that reached main, and the pointer is what a reader follows instead.
//
// #1183 closed three holes in that reading, and each case that closed one is here beside the fact
// it holds. The megabytes-an-hour shape was spelled in the order the page never used, so the page's
// half of that case was green for a sentence it could not match: the shapes are now fed the removed
// sentences, in the words they were written in. The kind count was read off the page's own shard
// table, so a fourth kind would have left the page and both surfaces saying three: it is read from
// `KINDS` in src/observability/journal.js, and both prose surfaces must state that multiplier. And
// the retention slice ran to the next `## ` while its comment said "the next heading of the same
// level", which made a sentence under `### Privacy` a retention figure: it stops at the next heading
// of any level.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { commentRuns, withoutComments } from './manifest-reader.js'
import { KINDS } from '../../src/observability/journal.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEPLOYMENT = 'deploy/manifests/deployment.yaml'
const PAGE = 'docs/telemetry.md'
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')

const MiB = 1024 * 1024
const HOUR_MS = 60 * 60 * 1000
const inMiB = bytes => Math.round(bytes / MiB)

const DEPLOY_TEXT = read(DEPLOYMENT)
const PAGE_TEXT = read(PAGE)

// One env value the deployment sets, read off its own line. A missing name is a throw: a guard
// that guessed at a default would pass on a manifest that stopped declaring the bound.
function envNumber (text, name) {
  const found = withoutComments(text).match(new RegExp('^\\s*- name: ' + name + '\\n\\s*value: "?(\\d+)"?$', 'm'))
  assert.notEqual(found, null, DEPLOYMENT + ' no longer sets ' + name + ', and this file reads it: ' +
    'restore the name, or move the fact and this file together')
  return Number(found[1])
}

// The journal volume's own ceiling, off the emptyDir it is mounted from.
function volumeLimitBytes (text) {
  const found = withoutComments(text).match(/^\s*- name: journal\n\s*emptyDir:\n\s*sizeLimit: (\d+)Mi$/m)
  assert.notEqual(found, null, DEPLOYMENT + ' no longer declares the journal volume as a sizeLimit in Mi, ' +
    'and this file reads that shape: restore it, or move the fact and this file together')
  return Number(found[1]) * MiB
}

// The page's section on sealing and retention, by its heading, sliced to the next heading of any
// level: the section ends where the page starts another subject, and `### Privacy` is one. It ran to
// the next `## ` until #1183, which read a sentence under Privacy as a retention figure.
function retentionSection (page) {
  const heading = '\n### Sealing and retention\n'
  const open = page.indexOf(heading)
  assert.notEqual(open, -1, PAGE + ' no longer has a "Sealing and retention" section, and this file ' +
    'reads it: restore the heading, or move the fact and this file together')
  const after = open + heading.length
  const next = page.slice(after).search(/\n#{1,6} /)
  return page.slice(open, next === -1 ? page.length : after + next)
}

// One shard per hour and frame kind, so the directory can hold the budget plus one unsealed shard
// of each kind. This counts the page's shard table, and the case below holds it to KINDS rather than
// trusting it: the set this arithmetic moves with is src/observability/journal.js's, so a fourth kind
// fails there instead of moving a count taken from the page.
function kinds (page) {
  const at = page.indexOf('\n| Name | Holds |\n')
  assert.notEqual(at, -1, PAGE + ' no longer carries the shard table, and this file reads its rows')
  const table = page.slice(at).split('\n\n')[0]
  const found = [...table.matchAll(/^\| `journal-[^|]*\| /gm)].length
  assert.ok(found >= 1, 'the shard table names one row per kind, and this file reads ' + found +
    ': a table it cannot read would report every count as a finding, which is a different defect')
  return found
}

// The deployment's comments about the journal: every run that names it. A rate stated anywhere
// else in the file is another subject's.
function journalComments (text) {
  const runs = commentRuns(text).filter(run => /journal/i.test(run.text))
  assert.ok(runs.length >= 2, DEPLOYMENT + ' has ' + runs.length + ' comment runs about the journal, ' +
    'and this file reads the retention rule in one and the volume in the other')
  return runs.map(run => run.text).join('\n')
}

// The two shapes that carried the stale figures, spelled as they were written. Each is a number
// stated where the shard's own manifest is the instrument. They are declared here, above every case
// that reads them, because #1183's fixture feeds each shape the sentence it was written for: a regex
// copied into that fixture would keep passing after the guard's own copy stopped matching.
//
// The hour shape's 60 characters are the words a sentence put between "an hour" and the figure, and
// the period it cannot cross is the end of a sentence. A removed sentence that spaced them further
// apart is one this reads no figure from, which the fixture below would not catch.
const STALE = [
  { id: 'rate', what: 'a measured rate a minute', says: /MB\/min/ },
  { id: 'hour', what: 'megabytes an hour', says: /an hour[^.]{0,60}(two|[\d.]+)\s*(mega)?bytes/i }
]

const staleShape = id => {
  const shape = STALE.find(entry => entry.id === id)
  assert.ok(shape !== undefined, 'this file no longer declares the stale shape ' + id +
    ', and a fixture below feeds it a sentence: declare the shape, or fix the fixture')
  return shape.says
}

// The rate findings a surface carries: one per stale shape that surface states. #1171's case asks
// for none, and #1183's cases feed it a sentence put back where the guard reads, which is what makes
// the shape a guard rather than a regex nobody has seen match.
const rateFindings = surfaces => surfaces.flatMap(surface =>
  STALE.filter(stale => stale.says.test(surface.text))
    .map(stale => surface.name + ' states ' + stale.what))

// The sentences #1171 removed from main, in the words they were written in, each beside the shape
// that has to catch it. #1183: the megabytes-an-hour shape was spelled in the order the page never
// used, so the page's half of that case was green for a sentence it could not match.
const REMOVED = [
  {
    fixture: 'the deployment\'s measured rate, put back',
    sentence: 'At the measured 4.07 MB/min the budget keeps about an hour of frames.',
    shape: 'rate'
  },
  {
    fixture: 'the page\'s megabyte an hour, put back',
    sentence: 'The 48-hour horizon is what dropping the entity stream buys: an hour of everything ' +
      'the policy keeps is about two megabytes.',
    shape: 'hour'
  },
  {
    fixture: 'the deployment\'s other megabyte an hour, put back',
    sentence: 'The entity stream is dropped and chunks are length-only, so an hour is about two ' +
      'megabytes and 48 hours fits the budget.',
    shape: 'hour'
  }
]

const BUDGET = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES')
const SEAL = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_BYTES')
const AGE = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_AGE_MS')
const LIMIT = volumeLimitBytes(DEPLOY_TEXT)
const RETENTION = retentionSection(PAGE_TEXT)
const JOURNAL_COMMENTS = journalComments(DEPLOY_TEXT)

// The page's retention section as one surface, and the two prose surfaces beside each other. Both
// cases below that read a sentence read them here, so a third surface is one edit and not three.
const retentionSurface = pageText => ({ name: PAGE + '\'s retention section', text: retentionSection(pageText) })
const JOURNAL_SURFACES = [
  { name: DEPLOYMENT + '\'s journal comments', text: JOURNAL_COMMENTS },
  retentionSurface(PAGE_TEXT)
]

test('#1171 the page restates the journal budget the deployment sets, and the limit clears it', () => {
  for (const [name, bytes] of [
    ['MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES', BUDGET],
    ['MONOPLAYER_JOURNAL_MAX_BYTES', SEAL]
  ]) {
    assert.ok(RETENTION.includes(inMiB(bytes) + ' MiB'),
      PAGE + '\'s retention section does not state ' + inMiB(bytes) + ' MiB, which ' + DEPLOYMENT +
        ' sets for ' + name + ': restate the bound the manifest sets, or change both together')
  }

  assert.ok(RETENTION.includes('one shard per kind'),
    PAGE + '\'s retention section no longer says what the room above the budget is for, and the ' +
      'deployment comment rests on it: a shard being written is never pruned, so the directory ' +
      'holds the budget plus one shard of each kind')

  // #1183: the kind count is the journal's, not the page's. The page's own shard table is held to
  // it in its own case below, so a fourth kind fails there and this arithmetic moves with the code.
  const holds = BUDGET + KINDS.length * SEAL
  assert.ok(LIMIT > holds,
    DEPLOYMENT + '\'s journal volume is ' + inMiB(LIMIT) + ' MiB, and the retention it declares ' +
      'holds up to ' + inMiB(holds) + ' MiB (' + inMiB(BUDGET) + ' MiB + ' + KINDS.length + ' x ' +
      inMiB(SEAL) + ' MiB). Raise the sizeLimit, or lower a bound: the volume is the backstop and ' +
      'sits above both')

  assert.equal(Math.round(AGE / HOUR_MS), 48,
    DEPLOYMENT + ' sets MONOPLAYER_JOURNAL_MAX_AGE_MS to ' + Math.round(AGE / HOUR_MS) + ' hours, ' +
      'and ' + PAGE + ' tells a reader 48: the page states the age cap the manifest sets')
  assert.match(PAGE_TEXT, /keeps 48 hours/, PAGE + ' no longer states the 48-hour age cap')
})

test('#1171 neither surface prices an hour of frames itself, and both point at the shard manifest', () => {
  assert.deepEqual(rateFindings(JOURNAL_SURFACES), [],
    'a surface states a rate of its own, and no test reads that figure (#1171). What an hour of ' +
      'frames costs is the frames shard\'s own manifest: point at `bytes` and ' +
      '`node tools/journal.mjs manifest`, or state the figure beside a test that reads it')

  for (const surface of JOURNAL_SURFACES) {
    assert.match(surface.text, /tools\/journal\.mjs/,
      surface.name + ' no longer names the command that reports what an hour of frames costs. The ' +
        'hourly figure is that manifest\'s, so the sentence that used to carry one points at it')
  }
})

// #1183: a matcher nobody has seen match is not a guard. Each shape is fed the sentence it exists
// to catch, so a rewrite of the shape that stops matching its own subject fails here instead of
// leaving a page or a manifest free to carry the figure back.
test('#1183 each stale shape still matches the sentence it was written for', () => {
  for (const removed of REMOVED) {
    assert.match(removed.sentence, staleShape(removed.shape),
      removed.fixture + ': the shape no longer matches the sentence it exists to catch, so that sentence ' +
        'could come back and this file would stay green. Spell the shape as the sentence was written, ' +
        'not in the order a different sentence used')
  }
})

// #1183: the kind count is a fact `src/observability/journal.js` owns, and this file read it off the
// page's own shard table. A fourth kind would leave the page, the manifest comment and the room above
// the budget saying three, and the cases above would keep passing on the page's own arithmetic. So
// the count and the multiplier are read as findings, and the case below feeds both a fourth kind,
// which is the only way to see a reader that agrees with itself.

// Every `N × M MiB` a surface states. A surface may state it more than once, so this returns all of
// them: one stale copy beside a current one is a reader who takes the stale one.
function statedKinds (text) {
  return [...text.matchAll(/(\d+)\s*(?:×|x)\s*(\d+) MiB/g)]
    .map(found => ({ kinds: Number(found[1]), sealMiB: Number(found[2]) }))
}

// What a surface says about the room above the budget, held to the kinds the journal writes. A
// surface that states the multiplier in another unit, or not at all, is a finding: that sentence is
// where a reader plans capacity from.
function shardFindings (pageText, surfaces, kindCount = KINDS.length) {
  const findings = []
  const rows = kinds(pageText)
  if (rows !== kindCount) {
    findings.push(PAGE + ' names ' + rows + ' journal shard kinds, and src/observability/journal.js ' +
      'writes ' + kindCount + ' (' + KINDS.join(', ') + '): the kind list is that module\'s, so add the ' +
      'row of a kind it writes and the table lacks, or delete the kind that has no row')
  }
  for (const surface of surfaces) {
    const stated = statedKinds(surface.text)
    if (stated.length === 0) {
      findings.push(surface.name + ' no longer states the room above the budget as "N × M MiB", and ' +
        'this file reads that shape: state it, or read the shape the surface uses now')
    }
    for (const entry of stated) {
      if (entry.kinds !== kindCount) {
        findings.push(surface.name + ' states ' + entry.kinds + ' × ' + entry.sealMiB + ' MiB, and ' +
          'src/observability/journal.js writes ' + kindCount + ' kinds')
      }
      if (entry.sealMiB !== inMiB(SEAL)) {
        findings.push(surface.name + ' states a ' + entry.sealMiB + ' MiB shard, and ' + DEPLOYMENT +
          ' seals at ' + inMiB(SEAL) + ' MiB')
      }
    }
  }
  return findings
}

test('#1183 both prose surfaces state the shard multiplier the journal writes', () => {
  assert.deepEqual(shardFindings(PAGE_TEXT, JOURNAL_SURFACES), [],
    'a surface whose multiplier is not the kind count is a reader planning capacity from a number ' +
      'no shard answers')
})

// The fixture is the proof the readers above are findings and not a comparison that always agrees:
// the journal gains a kind, nothing else changes, and both the page and the prose must report it.
test('#1183 a fourth kind fails the page table and both prose surfaces', () => {
  const oneMore = [...KINDS, 'wirecheck']
  const findings = shardFindings(PAGE_TEXT, JOURNAL_SURFACES, oneMore.length).join(' ')
  assert.match(findings, new RegExp('names ' + KINDS.length + ' journal shard kinds'),
    'a kind with no row in the page\'s shard table is a shard a reader cannot name')
  const statesTheOldCount = new RegExp('states ' + KINDS.length + ' × ' + inMiB(SEAL) + ' MiB, and ' +
    'src/observability/journal\\.js writes ' + oneMore.length + ' kinds', 'g')
  const reported = [...findings.matchAll(statesTheOldCount)].length
  assert.equal(reported, JOURNAL_SURFACES.length,
    'each prose surface is a finding of its own, and this read ' + reported + ': fixing one surface ' +
      'does not end the report')
})

// #1183: the slice stops at the next heading of any level. `### Privacy` follows the retention
// section, so a sentence written there is another section's; a slice that ran on to the next `##`
// would read it as a retention figure and send a reader to the wrong paragraph.
test('#1183 the retention slice stops at the next heading of any level', () => {
  const marker = 'a measured 4.07 MB/min is another section\'s sentence'
  const page = PAGE_TEXT.replace('\n### Privacy\n', '\n### Privacy\n\n' + marker + '.\n')
  assert.notEqual(page, PAGE_TEXT, 'the fixture lands: the page still opens a section headed Privacy')
  assert.ok(!retentionSection(page).includes(marker),
    'the slice ran past the next heading, so a sentence under another heading was read as a retention ' +
      'figure: cut at the next heading of any level, or say in the comment that the slice runs to the ' +
      'next `## `')
})

// #1183: and the slice still holds the section it names. Each sentence #1171 removed is put back under
// the retention heading, in the words it was written in, and the guard's own reader has to report it:
// a slice that stopped at the heading itself would leave every one of them unread.
test('#1183 a removed sentence put back in the retention section is a finding', () => {
  const heading = '\n### Sealing and retention\n'
  for (const removed of REMOVED) {
    const page = PAGE_TEXT.replace(heading, heading + '\n' + removed.sentence + '\n')
    assert.notEqual(page, PAGE_TEXT, removed.fixture + ': the fixture lands, the page still opens the ' +
      'retention heading')
    const findings = rateFindings([retentionSurface(page)])
    assert.equal(findings.length, 1, removed.fixture + ': a sentence put back in the section the guard ' +
      'reads is one finding, and this read ' + (findings.length === 0 ? 'none' : findings.join(', ')))
  }
})
