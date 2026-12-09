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
// that lies about what it checked (test/tooling/product-core-map.test.js). The two shapes below
// are the two that reached main, and the pointer is what a reader follows instead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { commentRuns, withoutComments } from './manifest-reader.js'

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

// The page's section on sealing and retention, by its heading, sliced to the next heading of the
// same level so a paragraph added below it is another section's.
function retentionSection (page) {
  const open = page.indexOf('\n### Sealing and retention\n')
  assert.notEqual(open, -1, PAGE + ' no longer has a "Sealing and retention" section, and this file ' +
    'reads it: restore the heading, or move the fact and this file together')
  const close = page.indexOf('\n## ', open + 1)
  return page.slice(open, close === -1 ? page.length : close)
}

// One shard per hour and frame kind, so the directory can hold the budget plus one unsealed
// shard of each kind. The kinds are the shard table's rows in the page, read rather than listed,
// because a fourth kind is a fact that moves this arithmetic.
function kinds (page) {
  const at = page.indexOf('\n| Name | Holds |\n')
  assert.notEqual(at, -1, PAGE + ' no longer carries the shard table, and this file reads its rows')
  const table = page.slice(at).split('\n\n')[0]
  const found = [...table.matchAll(/^\| `journal-[^|]*\| /gm)].length
  assert.ok(found >= 3, 'the shard table names one row per kind, and this file reads ' + found)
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

const BUDGET = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES')
const SEAL = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_BYTES')
const AGE = envNumber(DEPLOY_TEXT, 'MONOPLAYER_JOURNAL_MAX_AGE_MS')
const LIMIT = volumeLimitBytes(DEPLOY_TEXT)
const RETENTION = retentionSection(PAGE_TEXT)
const JOURNAL_COMMENTS = journalComments(DEPLOY_TEXT)

test('#1171 the page restates the journal budget the deployment sets, and the limit clears it', () => {
  const shards = kinds(PAGE_TEXT)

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

  const holds = BUDGET + shards * SEAL
  assert.ok(LIMIT > holds,
    DEPLOYMENT + '\'s journal volume is ' + inMiB(LIMIT) + ' MiB, and the retention it declares ' +
      'holds up to ' + inMiB(holds) + ' MiB (' + inMiB(BUDGET) + ' MiB + ' + shards + ' x ' +
      inMiB(SEAL) + ' MiB). Raise the sizeLimit, or lower a bound: the volume is the backstop and ' +
      'sits above both')

  assert.equal(Math.round(AGE / HOUR_MS), 48,
    DEPLOYMENT + ' sets MONOPLAYER_JOURNAL_MAX_AGE_MS to ' + Math.round(AGE / HOUR_MS) + ' hours, ' +
      'and ' + PAGE + ' tells a reader 48: the page states the age cap the manifest sets')
  assert.match(PAGE_TEXT, /keeps 48 hours/, PAGE + ' no longer states the 48-hour age cap')
})

test('#1171 neither surface prices an hour of frames itself, and both point at the shard manifest', () => {
  // The two shapes that carried the stale figures, spelled as they were written. Each is a
  // number stated where the shard's own manifest is the instrument.
  const STALE = [
    { what: 'a measured rate a minute', says: /MB\/min/ },
    { what: 'megabytes an hour', says: /megabytes? an hour/i }
  ]

  const surfaces = [
    { name: DEPLOYMENT + '\'s journal comments', text: JOURNAL_COMMENTS },
    { name: PAGE + '\'s retention section', text: RETENTION }
  ]

  for (const surface of surfaces) {
    for (const stale of STALE) {
      assert.doesNotMatch(surface.text, stale.says,
        surface.name + ' states ' + stale.what + ', and no test reads that figure (#1171). What an ' +
          'hour of frames costs is the frames shard\'s own manifest: point at `bytes` and ' +
          '`node tools/journal.mjs manifest`, or state the figure beside a test that reads it')
    }
    assert.match(surface.text, /tools\/journal\.mjs/,
      surface.name + ' no longer names the command that reports what an hour of frames costs. The ' +
        'hourly figure is that manifest\'s, so the sentence that used to carry one points at it')
  }
})
