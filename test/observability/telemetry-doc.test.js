// docs/telemetry.md against the exporter it describes (#48). The metrics
// section spells the OTLP temporality value, so the number and the word beside
// it have to be the pair src/observability/telemetry.js sends.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTelemetry } from '../../src/observability/telemetry.js'
import { RECORD_IDENTITY_FIELDS } from '../../src/core/channels.js'
import { LIBRARY_LOGIN_REFUSALS, MAX_REFUSAL_REASONS, PICKER_REFUSAL_REASONS, WITHHELD_REASONS } from '../../src/legs/live-front.js'
import { CLAIM_REFUSAL } from '../../src/core/claims.js'
import { OVERFLOW_KEY, UNKNOWN_KEY } from '../../src/core/bounded-counter.js'
import { PICK_VERBS } from '../../src/core/picker.js'
import { DENY_REASONS } from '../../src/custody/attach.js'
import { pickerClaimOutcome, sampleHeartbeatGroups } from '../../src/service/start-live.js'
import { S2C_FRAME_RESULT } from '../../src/service/monoplayer.js'
import { CHANNEL_WRITE_PATHS } from '../../src/observability/journal.js'
import { DECISION, PLAY_PER_LEG } from '../../src/core/clientbound-policy.js'
import { blockAfter, countedSites, endSites, functionBody, literalNames, topLevelNames } from '../support/source-scan.js'
import { documentedFields } from '../support/doc-fields.js'
import { counterFamily } from '../support/counter-family.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DOC = path.join(ROOT, 'docs', 'telemetry.md')
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')
const START_LIVE = read('src/service/start-live.js')
const LIVE_FRONT = read('src/legs/live-front.js')
const PICKER = read('src/core/picker.js')
const SERVICE = read('src/service/monoplayer.js')
const TELEMETRY = read('docs/telemetry.md')
const NOW = 1_700_000_000_000

// The OTLP AggregationTemporality enum: 0 unspecified, 1 delta, 2 cumulative.
// The doc quotes the number, so it has to use this name for it.
const OTLP_NAME = { 1: 'delta', 2: 'cumulative' }

// The temporality the exporter really sends, read off the payload rather than
// off the literal, so the doc is compared to behaviour.
async function sentTemporality () {
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, text: async () => '{}' }
  }
  const telemetry = createTelemetry({
    env: { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318' },
    fetchImpl,
    clock: () => NOW
  })
  telemetry.metric('monoplayer.frames', 1, { direction: 's2c' })
  await telemetry.flush()
  await telemetry.close()

  const metrics = bodies[0].resourceMetrics[0].scopeMetrics[0].metrics
  return metrics.find(metric => metric.sum).sum.aggregationTemporality
}

// Every file under docs/, so a stray second claim elsewhere cannot hide from
// the once-only assertion.
function docFiles (dir = path.join(ROOT, 'docs'), found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) docFiles(full, found)
    else found.push(full)
  }
  return found
}

// #416: the identity table is read off the module that decides the shape, so a
// fourth identity key, or a row that names a key the code stopped writing, is a
// failure here rather than a reader's confusion.
test('#416 the doc names every identity key a record can carry, and why one is absent', () => {
  const doc = fs.readFileSync(DOC, 'utf8')
  const missing = RECORD_IDENTITY_FIELDS.filter(field => !doc.includes('| `' + field + '` |'))
  assert.deepEqual(missing, [], 'docs/telemetry.md does not name: ' + missing.join(', '))
  assert.ok(doc.includes('carries `account` and no `body` key'),
    'the doc says why a record written before a body exists carries none')
})

test('the doc calls the exporter temporality by its OTLP name', async () => {
  const sent = await sentTemporality()
  const name = OTLP_NAME[sent]
  assert.ok(name, 'the exporter sends a temporality OTLP gives a name to: ' + sent)

  const doc = fs.readFileSync(DOC, 'utf8')
  const line = doc.split('\n').find(entry => entry.includes('aggregationTemporality'))
  assert.ok(line, 'the metrics section quotes the aggregationTemporality value')
  assert.match(line, new RegExp('aggregationTemporality: ' + sent + '\\b'), 'the doc quotes the value the exporter sends')
  assert.ok(line.includes(name), 'the doc calls value ' + sent + ' ' + name + ': ' + line)

  for (const [value, other] of Object.entries(OTLP_NAME)) {
    if (Number(value) === sent) continue
    assert.ok(!line.includes(other), 'the doc does not call value ' + sent + ' ' + other + ': ' + line)
  }
})

// #331: the start record and the table that documents it name the same labels. A
// rename that leaves the doc naming a field the record stopped writing is worse
// than the duplicate it removed. The doc would describe a fact nobody reports.
// One direction only: the table documents the fields a reader needs, and it never
// claimed to be the whole record.
// Read the labels the `log('startLive', {...})` call writes: the block by brace matching, then
// the lines at its own depth, so a nested object contributes its own name and no inner key.
function recordLabels (source) {
  return new Set(topLevelNames(blockAfter(source, "log('startLive', {",
    'the startLive record in src/service/start-live.js').body))
}

// Read the fields the doc's `startLive` rows name. A dotted name such as
// `control.whitelistReload` is a key of the nested object, so its first segment is
// the record's label.
function documentedLabels (doc) {
  return doc.split('\n')
    .filter(line => line.startsWith('| `startLive`'))
    // Read the Field column only, so a backticked word in the Meaning column is not a label.
    .flatMap(line => [...(line.split('|')[2] ?? '').matchAll(/`([^`]+)`/g)].map(match => match[1]))
    .map(name => name.split('.')[0])
}

test('the start record writes every label the telemetry table names', () => {
  const written = recordLabels(START_LIVE)
  const documented = documentedLabels(TELEMETRY)
  assert.ok(documented.length > 0, 'the table documents the startLive record')
  const missing = documented.filter(name => !written.has(name))
  assert.deepEqual(missing, [], 'docs/telemetry.md names a startLive field the record does not write: ' + missing.join(', '))
})

// #290: the claim report is shaped in one place, and the doc describes it. The
// keys are read off `claimReport`'s returned literal, so a fifth field, or a
// rename, fails here instead of leaving a page that describes a record nobody
// writes. Each field sits at the literal's own depth, so nothing nested leaks in.
function claimReportKeys (source) {
  const at = source.indexOf('function claimReport (outcome) {')
  assert.notEqual(at, -1, 'src/legs/live-front.js shapes the claim report')
  const body = source.slice(at, source.indexOf('\n  }', at))
  return [...body.matchAll(/^\s+(\w+):/gm)].map(match => match[1])
}

test('#290 the doc names the claim report the front shapes, and the lines it writes', () => {
  const keys = claimReportKeys(LIVE_FRONT)
  assert.ok(keys.length > 0, 'claimReport returns a literal the guard can read')
  const missing = keys.filter(key => !TELEMETRY.includes('`' + key + '`'))
  assert.deepEqual(missing, [], 'docs/telemetry.md does not name: ' + missing.join(', '))

  // The three lines the doc describes are three lines the leg writes.
  for (const line of ['pickerClaim', 'pickerClaimRefused', 'pickerClaimReleased']) {
    assert.ok(LIVE_FRONT.includes("'" + line + "'"), 'src/legs/live-front.js writes ' + line)
    assert.ok(TELEMETRY.includes(line), 'docs/telemetry.md names ' + line)
  }
})

test('#290 the doc names the claim counter, its attribute, and every outcome it sends', () => {
  const row = TELEMETRY.split('\n').find(line => line.startsWith('| `monoplayer.picker_claims`'))
  assert.ok(row, 'docs/telemetry.md documents monoplayer.picker_claims')
  assert.match(row, /\|\s*sum\s*\|/, 'the row says the series is a sum')
  assert.ok(row.includes('`outcome`'), 'the row names the one attribute it carries')

  const sent = [
    pickerClaimOutcome({ granted: true, repeated: false, reason: null }),
    pickerClaimOutcome({ granted: true, repeated: true, reason: null }),
    pickerClaimOutcome({ granted: false, repeated: false, reason: 'body_claimed' })
  ]
  for (const outcome of sent) {
    assert.ok(row.includes('`' + outcome + '`'), 'the row explains outcome ' + outcome)
  }
})

// #670: a client the picker ends because the lane offers no rows is a client the refusal
// map answers for, like the one whose dialog the leg could not write: both are pickers
// the lane could not give, not only requests it turned down. The page has to name the
// word, and say where the offer's own cause went, because that parser code is the fact
// an operator repairs a file from (#315, #372).
test('#670 the page counts a lane with no rows as a refusal, and says where the offer cause went', () => {
  const row = prefix => TELEMETRY.split('\n').find(line => line.startsWith(prefix))
  const refusals = row('| `front.pickerRefusals`')
  const pickers = row('| `front.pickers`')
  assert.ok(refusals, 'the page documents the refusal map')
  assert.ok(pickers, 'and the picker join counters')

  assert.ok(refusals.includes('`empty_offer`'),
    'the refusal row names the word a lane with no rows counts under')
  assert.match(refusals, /pickerEmpty[^|]*offerReason/,
    'and says where the offer own cause went, so a reader does not look for it in `reason`')
  assert.match(pickers, /no row to offer/,
    'the join row says such a join is counted there too, because it was served before it ended')
})

// #670: the cap is headroom over the closed set, and the set is that row. A word added to
// the row without raising the bound is a word `bumpBounded` folds into `other` the moment the
// map is full, which reads as a reason nobody named (#435). So the two move together or this
// fails. The row names one word that counts nowhere, `no_client`, which is why clearing every
// word leaves the keys one slot of headroom, as #435's rule asks.
test('#670 the refusal bound clears every reason the refusal row names', () => {
  const row = TELEMETRY.split('\n').find(line => line.startsWith('| `front.pickerRefusals`'))
  assert.ok(row, 'the page documents the refusal map')
  const words = [...new Set([...row.matchAll(/`([^`]+)`/g)].map(match => match[1]))]
    .filter(word => /^[a-z][a-z0-9_]*$/.test(word))

  assert.ok(words.length > 2, 'the row names its reasons in backticks, not in prose')
  assert.ok(MAX_REFUSAL_REASONS >= words.length,
    'MAX_REFUSAL_REASONS is ' + MAX_REFUSAL_REASONS + ' and the row names ' + words.length +
      ' reasons, so the bound no longer clears the set: raise it with the set in PICKER_REFUSAL_REASONS, ' +
      'and declare a reason that is no key in the #671 case below')
})

// The snake_case words a piece of source quotes. A reason is one word with no capital in
// it, which is what tells one from an event name or a record field.
const quotedWords = text => [...new Set([...text.matchAll(/'([a-z][a-z0-9_]*)'/g)].map(match => match[1]))]

// The words this leg can key its refusal map with: the literals its counted sites pass, and
// the landing's own closure. Three counted sites pass the answer's reason and one the
// outcome's, which is the word the board or the claim decided, so those are read from that
// module instead of this file.
function legWords (source) {
  const words = new Set()
  for (const site of countedSites(source)) {
    const named = site.body.match(/reason:\s*'([a-z][a-z0-9_]*)'/)
    if (named !== null) words.add(named[1])
  }
  const landing = functionBody(source, 'landSpectator')
  for (const call of landing.matchAll(/\brefused\(([^)]*)\)/g)) {
    for (const quoted of call[1].matchAll(/'([a-z][a-z0-9_]*)'/g)) words.add(quoted[1])
  }
  for (const named of landing.matchAll(/reason:\s*'([a-z][a-z0-9_]*)'/g)) words.add(named[1])
  return [...words].sort()
}

// The two reasons the picker board writes and the refusal set never holds: a frame that is
// not this dialog's counts nothing, so the client keeps its dialog instead of being refused
// (#257). Each is pinned to that answer in the case below.
const PICKER_UNCOUNTED = ['not_a_click', 'not_a_pick']

// One module's refusal reasons, read the way that module states them. Four modules decide one
// between them, and each says so in its own shape. A module that starts deciding reasons and
// is named nowhere here would still be caught by the page comparison only if its reasons
// reached the page, which is why the four are named rather than found.
const WRITERS = {
  // The claim board's own map, imported: a reason cannot be added there without arriving here.
  'src/core/claims.js': () => Object.values(CLAIM_REFUSAL),
  // The picker board answers a click with a `reason: '<reason>'` literal. Its `case` arms name
  // reasons someone else wrote, so this asks for a write and not a read.
  'src/core/picker.js': () => [...new Set([...PICKER.matchAll(/reason:\s*'([a-z][a-z0-9_]*)'/g)].map(match => match[1]))]
    .filter(reason => !PICKER_UNCOUNTED.includes(reason)),
  // The Spectate answer. Its own reasons are the `reason:` literals it returns, and the rest are
  // the words of the one helper it assigns to `reason`, which is where `body_down` and
  // `body_not_warm` are decided. A log field or a state name in that body is not read.
  'src/service/monoplayer.js': () => {
    const answer = functionBody(SERVICE, 'spectateBody')
    const reasons = [...new Set([...answer.matchAll(/reason:\s*'([a-z][a-z0-9_]*)'/g)].map(match => match[1]))]
    const helper = answer.match(/const reason = (\w+)\(\)/)
    return helper === null ? reasons : reasons.concat(quotedWords(functionBody(SERVICE, helper[1])))
  },
  // This leg's counted sites and its one landing closure.
  'src/legs/live-front.js': () => legWords(LIVE_FRONT)
}

// #671: the row's closed set, read against the code that writes it, in both directions.
//
// The row claims a closed set, and until this case nothing read the claim: #670 and #708 each
// moved the set inside four hours and the page did not fail with them. The code side is
// `PICKER_REFUSAL_REASONS` (src/legs/live-front.js), the one list of the reasons that map can
// be keyed by, so the set is stated once in code and once for an operator, and this holds the
// two equal.
//
// Four modules decide a reason, and each is read the way it states one: the claim board's
// `CLAIM_REFUSAL` is a map, imported; the picker board's are the literals it answers a click
// with; the Spectate answer's are its own literals and the helper it assigns to `reason`; and
// the leg's own are its counted sites and the closure its landing refuses through. A new
// reason on either side fails here, and the failure names the row to edit.
//
// It reads names and no behaviour: test/legs/picker-numbers.test.js and
// test/legs/picker-ends.test.js are what read a refusal's count and record off a real leg. What
// it cannot see: a reason that reaches a site through a variable rather than a literal, a reason
// a module answers through a path neither reader below names, and a reason that moved from one
// of the four modules to another, because the set says which reasons exist and not which module
// decides each.
test('#671 the refusal row names every reason the code writes, and no other', () => {
  const row = TELEMETRY.split('\n').find(line => line.startsWith('| `front.pickerRefusals`'))
  assert.ok(row, 'the page documents the refusal map')

  // The three backticked reasons in the row that are not reasons: the two buckets the rule adds
  // (`UNKNOWN_KEY` for a key that is not a name, `OVERFLOW_KEY` past the cap) and the one
  // sentence that reaches no client. A row that stops naming one fails here, so this list
  // cannot go stale.
  const NOT_A_REASON = [UNKNOWN_KEY, OVERFLOW_KEY, 'no_client']
  const backticked = [...new Set([...row.matchAll(/`([^`]+)`/g)].map(match => match[1]))]
    .filter(entry => /^[a-z][a-z0-9_]*$/.test(entry))
  for (const reason of NOT_A_REASON) {
    assert.ok(backticked.includes(reason),
      'the row no longer names `' + reason + '`, which this case reads as not a reason: drop it from that list')
  }
  const pageReasons = backticked.filter(entry => !NOT_A_REASON.includes(entry)).sort()

  const setReasons = [...PICKER_REFUSAL_REASONS].sort()
  const written = new Set(Object.values(WRITERS).flatMap(read => read()))

  // Each module against the set first, so the failure names the module that wrote the reason
  // and not only that something, somewhere, is short.
  for (const [module, read] of Object.entries(WRITERS)) {
    const unnamed = read().filter(reason => !setReasons.includes(reason))
    assert.deepEqual(unnamed, [],
      module + ' writes ' + unnamed.join(', ') + ', and PICKER_REFUSAL_REASONS does not name ' +
        (unnamed.length === 1 ? 'it' : 'them') + ': add each to that list, and to docs/telemetry.md\'s ' +
        '`front.pickerRefusals` row')
  }
  const unwritten = setReasons.filter(reason => !written.has(reason))
  assert.deepEqual(unwritten, [],
    'PICKER_REFUSAL_REASONS names ' + unwritten.join(', ') + ', and no module writes ' +
      (unwritten.length === 1 ? 'it' : 'them') + ': delete ' + (unwritten.length === 1 ? 'it' : 'them') +
      ', or add the module that decides ' + (unwritten.length === 1 ? 'it' : 'them'))

  // The picker board's two uncounted reasons, each pinned to the answer it is: an ignored frame
  // is not a refusal, which is why neither is in the set.
  assert.match(PICKER, /if \(action\.reason === 'not_a_click'\)[\s\S]{0,300}?kind: 'ignore'/,
    'not_a_click is the branch that answers nothing, which is why it counts nowhere')
  assert.match(PICKER, /\{ kind: 'ignore',[^}]*reason: 'not_a_pick'/,
    'and not_a_pick is that answer\'s own reason')
  assert.notEqual(functionBody(SERVICE, 'spectateBody').match(/const reason = (\w+)\(\)/), null,
    'the Spectate answer names two of its reasons through the helper it assigns to reason, and the reader above follows it')

  const missingFromPage = setReasons.filter(reason => !pageReasons.includes(reason))
  assert.deepEqual(missingFromPage, [],
    'the code writes ' + missingFromPage.join(', ') + ', and docs/telemetry.md\'s `front.pickerRefusals` row ' +
      'omits ' + (missingFromPage.length === 1 ? 'it' : 'them') + ': add ' +
      (missingFromPage.length === 1 ? 'it' : 'each') + ' to that row')

  const notWritten = pageReasons.filter(reason => !setReasons.includes(reason))
  assert.deepEqual(notWritten, [],
    'docs/telemetry.md\'s `front.pickerRefusals` row names ' + notWritten.join(', ') +
      ', and no module writes ' + (notWritten.length === 1 ? 'it' : 'them') + ': delete ' +
      (notWritten.length === 1 ? 'it' : 'them') + ' from that row, or add the module that writes ' +
      (notWritten.length === 1 ? 'it' : 'them') + ' to PICKER_REFUSAL_REASONS')

  // #435's rule, read from both sides now: the cap clears the set and the two buckets the rule
  // adds, so a reason added to the set without raising it is a reason `bumpBounded` folds into
  // `other` the moment the map is full, which reads as a reason nobody named.
  assert.equal(MAX_REFUSAL_REASONS, setReasons.length + 3,
    'MAX_REFUSAL_REASONS is ' + MAX_REFUSAL_REASONS + ' and the set is ' + setReasons.length +
      ' reasons: the cap is the set, the two buckets (`unknown`, `other`) and one clear, so raise it with the set')
})

// #722: the sessionserver's refusal is the one front refusal no denial counts, so the
// page owes it a row of its own, in the reason word the code writes. The three places
// that have to agree are read here: the doc's three rows (the series, the leg's counter,
// and the library-wide total it is a subset of, #742), the leg's table entry that names
// the word, and the sampler that turns that counter into a sum. A rename in any one of
// them is a lane whose number an operator cannot find.
test('#722 the doc names the sessionserver refusal, its reason, and the counter behind it', () => {
  const row = prefix => TELEMETRY.split('\n').find(line => line.startsWith(prefix))
  const series = row('| `monoplayer.session.refused`')
  const counter = row('| `front.sessionVerificationRefused`')
  assert.ok(series, 'docs/telemetry.md documents monoplayer.session.refused')
  assert.ok(counter, 'and the leg counter the sum is sampled from')
  assert.match(series, /\|\s*sum\s*\|/, 'the row says the series is a sum')
  assert.ok(series.includes('`' + DENY_REASONS.HASJOINED_FAILED + '`'),
    'the row names the reason the code sends, which is the attach check\'s own word for a failed hasJoined')
  assert.ok(counter.includes('front.denied'),
    'the row says this is not the denial count, because no review ran for such a client')

  // The denial row is where a reader used to learn that this case had no path. It says
  // where the number went instead, and does not name it twice.
  const denials = row('| `monoplayer.denials`')
  assert.ok(denials, 'the page documents the denial sum')
  assert.ok(denials.includes('monoplayer.session.refused'),
    'the denial row points at the sum that does count a session the sessionserver refused')

  // The record and the sum are the same fact in two places: the leg counts one and
  // writes it, and the service samples that count. #742 turned the single sentence into
  // the library's whole set, so the leg's half of this is the table's entry for the
  // sessionserver: one sentence, one word, and that word is the one this series carries.
  assert.equal(LIBRARY_LOGIN_REFUSALS.get('Failed to verify username!'), DENY_REASONS.HASJOINED_FAILED,
    'the leg still records the sessionserver\'s refusal under that reason')
  assert.match(START_LIVE, /front\.metrics\.sessionVerificationRefused/,
    'the service still samples the leg counter the doc names')
  assert.match(START_LIVE, /monoplayer\.session\.refused[\s\S]{0,200}DENY_REASONS\.HASJOINED_FAILED/,
    'and the series it writes carries the reason the doc names')

  // #742: the library's other refusals are a sum of their own, sampled per word off the
  // leg's map. The page and the sampler are read as the pair above is: a series an
  // operator cannot find is the same defect whether the leg or the service is the side
  // that moved.
  const library = row('| `monoplayer.library.refused`')
  assert.ok(library, 'docs/telemetry.md documents the library-wide sum')
  assert.match(library, /\|\s*sum\s*\|/, 'the row says the series is a sum')
  assert.match(START_LIVE, /monoplayer\.library\.refused[\s\S]{0,200}\{ reason \}/,
    'and the sampler writes it with the word the leg counted the refusal under')
})

// #709: the words `configurationEnded`'s `reason` can hold, read off the leg's own end
// sites. Every end takes three arguments and the reason is the second: a literal at eleven
// sites, and one string concatenation at the twelfth, which is the guard for a verb no lane
// carries. The scan that reads them is test/support/source-scan.js's (#764).

// The one end whose word is composed rather than written: the guard for a verb `PICK_VERBS`
// carries and this leg has no branch for. It is one pattern on the page, because it is one
// site in the code, and the page names the verbs the pattern takes.
const UNBUILT_SITE = /^'verb_' \+ [\w$]+\.verb \+ '_unbuilt'$/
const UNBUILT_WORD = 'verb_<verb>_unbuilt'

// The words the leg ends a client under: eleven of them, sorted.
function endWords (source) {
  const words = new Set()
  for (const site of endSites(source)) {
    const reason = site.args[1] ?? ''
    if (UNBUILT_SITE.test(reason)) {
      words.add(UNBUILT_WORD)
      continue
    }
    const literal = reason.match(/^'([a-z][a-z0-9_]*)'$/)
    assert.notEqual(literal, null,
      'the end site at byte ' + site.at + ' passes a reason this case cannot read: ' + reason +
        '. Give it a quoted word, or teach this case the shape it writes')
    words.add(literal[1])
  }
  return [...words].sort()
}

// The page's own section on that record, and the words its table states in the first cell. A
// word in another column, such as the refusal key a row explains, is not a word of this set.
function endSection (doc = TELEMETRY) {
  const at = doc.indexOf('\n### The picker end record\n')
  assert.notEqual(at, -1, 'docs/telemetry.md documents the picker end record')
  const next = doc.indexOf('\n#', at + 1)
  return doc.slice(at, next === -1 ? doc.length : next)
}

function endRows (doc = TELEMETRY) {
  const cells = line => line.split('|').map(cell => cell.trim())
  return endSection(doc).split('\n')
    .filter(line => /^\| `[a-z][a-z0-9_<>]*` \|/.test(line))
    .map(line => ({ word: cells(line)[1].replaceAll('`', ''), cells: cells(line) }))
}

// Every file under src/, which is where a record name is either written or read.
function sourceFiles (dir = path.join(ROOT, 'src'), found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, found)
    else if (entry.name.endsWith('.js')) found.push(full)
  }
  return found
}

// #709: the end line's reason is a second vocabulary on one client, and no page named it: an
// operator reading `picker_empty` on a journal line had to guess, when the map beside the same
// client was keyed `empty_offer`. The set is stated once in the leg's end sites and once for an
// operator, so this holds the two equal in both directions, the way #671 holds the refusal set.
// It reads names and no behaviour: test/legs/picker-ends.test.js is what ends a real leg and
// reads the record it wrote.
test('#709 the page names every word an ended client is recorded under, and no other', () => {
  const words = endWords(LIVE_FRONT)
  const rows = endRows()
  const pageWords = rows.map(row => row.word)

  // The set is closed only while the record has one write site: a second
  // record(client, 'configurationEnded', ...) in the leg would write a word no end site
  // passes, and this case would never see it.
  assert.equal(LIVE_FRONT.match(/'configurationEnded'/g).length, 1,
    'src/legs/live-front.js writes the record once, which is what makes its end sites the whole set: ' +
      "a second write site needs its own reader in this case, and its words in the table")

  assert.ok(endSection().includes('closed'),
    'the section claims the set is closed, which this case is what makes true')

  const missingFromPage = words.filter(word => !pageWords.includes(word))
  assert.deepEqual(missingFromPage, [],
    'src/legs/live-front.js ends a client under ' + missingFromPage.join(', ') + ', and docs/telemetry.md\'s ' +
      '"The picker end record" table omits ' + (missingFromPage.length === 1 ? 'it' : 'them') +
      ': add ' + (missingFromPage.length === 1 ? 'a row' : 'a row each') + ' saying what wrote it')

  const notWritten = pageWords.filter(word => !words.includes(word))
  assert.deepEqual(notWritten, [],
    'docs/telemetry.md\'s "The picker end record" table names ' + notWritten.join(', ') +
      ', and no end site in src/legs/live-front.js writes ' + (notWritten.length === 1 ? 'it' : 'them') +
      ': delete ' + (notWritten.length === 1 ? 'the row' : 'the rows') + ', or add the site that ends a client under it')

  // One row per word: a second row would let the table state two producers for one end.
  assert.deepEqual(pageWords.slice().sort(),
    pageWords.slice().sort().filter((word, index, all) => all.indexOf(word) === index),
    'the table names a word twice')

  // The pattern's verbs, off the module that owns them, in both directions: a verb the dialogs
  // gained, or a verb they dropped, is a section that no longer names what the pattern can take.
  const section = endSection()
  const named = section.match(/member of `PICK_VERBS` \(([^)]*)\)/)
  assert.notEqual(named, null, 'the section names the verbs the pattern takes, in a parenthetical after PICK_VERBS')
  const pageVerbs = [...named[1].matchAll(/`([a-z][a-z0-9_]*)`/g)].map(match => match[1]).sort()
  assert.deepEqual(pageVerbs, [...PICK_VERBS].sort(),
    'the section names ' + pageVerbs.join(', ') + ' as the verbs PICK_VERBS carries, and PICK_VERBS is ' +
      [...PICK_VERBS].join(', ') + ': name them all, and no other, in the parenthetical after PICK_VERBS')

  // The page says the failed disconnect carries the same reason, so the two records are one
  // word set here rather than a second one a reader has to find.
  assert.match(LIVE_FRONT, /configurationDisconnectFailed', \{\s*reason,/,
    'endConfiguration reports a disconnect it could not write under the same reason the end line carries')
})

// #709: which of the eleven is an interface and which is documentation of a decision is a claim
// about code, so this reads it off src/. One reader filters that record on one word, and a
// second reader on another word is a word the page calls documentation and no longer is. A line
// that names the record and quotes no word is a comment, so it is skipped; and a branch that
// compares the reason to a variable rather than to a literal is not seen here, because what the
// page claims is which words a reader names, and a word a reader names is a literal. The scan
// is one line wide: a filter that names the record on one line and compares `reason` on the
// next is invisible, and nothing in src/ reads that way today.
test('#709 only spectate_refused is branched on, and the page says which word it is', () => {
  const LEG = path.join('src', 'legs', 'live-front.js')
  const LOOPBACK = path.join('src', 'ladder', 'loopback.js')
  const mentions = []
  for (const file of sourceFiles()) {
    const relative = path.relative(ROOT, file)
    if (relative === LEG) continue
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (line.includes('configurationEnded')) mentions.push({ where: relative + ':' + (index + 1), line })
    })
  }
  const branches = mentions.filter(mention => /'[a-z][a-z0-9_]*'/.test(mention.line))
  assert.ok(branches.length > 0, 'the page names src/ladder/loopback.js as the record\'s one reader, and no file but the leg compares its reason with a word')

  for (const branch of branches) {
    const words = [...branch.line.matchAll(/'([a-z][a-z0-9_]*)'/g)].map(match => match[1])
    assert.deepEqual(words, ['spectate_refused'],
      branch.where + ' compares configurationEnded\'s reason with ' +
        (words.length === 0 ? 'no word' : words.join(', ')) +
        ', and the page says the only word a branch reads is spectate_refused: name that branch and its word in ' +
        '"The picker end record"\'s "Branched on" column, and in this case')
  }

  // The file the page names is the branch this case reads, so a reader that stops comparing the
  // record with a word leaves a row pointing at nothing.
  assert.ok(branches.some(branch => branch.where.startsWith(LOOPBACK + ':')),
    'docs/telemetry.md names src/ladder/loopback.js as the reader of spectate_refused, and it no longer compares the record with a word')

  // The table's third column, row by row: the one reader's path, or the word no.
  for (const row of endRows()) {
    const branched = row.cells[3] ?? ''
    if (row.word === 'spectate_refused') {
      assert.equal(branched, '`src/ladder/loopback.js`',
        'the row for ' + row.word + ' names the file that reads it, which is ' +
          branches.map(branch => branch.where).join(', '))
      continue
    }
    assert.equal(branched, 'no',
      'the row for ' + row.word + ' says no branch reads it, in the table\'s third column: ' + branched)
  }
})

// #1127: the channel group's rows, read page to record.
//
// #415's guard in test/service/heartbeat-groups.test.js reads the other direction: every key a
// sampled row writes is a row this page names. Together the two are the pair a field needs, so
// a field added to the record alone fails there and a field added to the page alone fails here.
// #419's guard in test/panel/groups.test.js holds this table to the panel's whitelist, which is
// why the row reaches the page as well as the log.
//
// The fixture carries every key the table says can be absent, so a documented field is missing
// here because the row stopped writing it and not because the fixture left it out. The second
// channel is a leg older than the square: the row writes the absence rather than dropping the key.
const CHANNEL_ROW_FIXTURE = {
  channels: [
    {
      id: 'holder-1',
      body: 'sky',
      role: 'driver',
      name: 'Bafbi',
      at: 1000,
      delivered: { frames: 2, play: 2, configuration: 0, bytes: 64, last: { state: 'play', name: 'map_chunk' }, replays: 1 },
      settings: null,
      settingsAt: null,
      view: { x: 3, z: -7, radius: 4 }
    },
    {
      id: 'holder-2',
      body: 'sky',
      role: 'spectator',
      name: 'Watcher',
      at: 1500,
      delivered: { frames: 1, play: 1, configuration: 0, bytes: 32, last: { state: 'play', name: 'map_chunk' }, replays: 0 },
      settings: null,
      settingsAt: null
    }
  ],
  claims: [{ body: 'sky', server: 'Sky', holder: 'holder-1', name: 'Bafbi', at: 900 }]
}

test('#1127 every channel field docs/telemetry.md names is a field the row writes', () => {
  // The Field column only, read by the parser test/panel/groups.test.js reads the same table
  // with, so the two guards cannot disagree about what a field name is.
  const named = documentedFields(TELEMETRY, 'channels[].')
  assert.ok(named.length > 0, 'docs/telemetry.md still has the channel group its rows are read from')

  const [driver, spectator] = sampleHeartbeatGroups({ front: CHANNEL_ROW_FIXTURE, now: 4000 }).channels
  // The driver's row is the one that holds every key: the fixture claims its body and stamps
  // its open, so the three fields the table says can be absent are present. A spectator holds
  // no claim, which is why its row is read for the square alone.
  const missing = named.filter(name => !(name in driver))
  assert.deepEqual(missing, [],
    'docs/telemetry.md names ' + missing.join(', ') + ', and the row writes none of ' +
      (missing.length === 1 ? 'it' : 'them') + ': write the field, or delete its row')

  // #1127: and the field this ticket adds, both ways a run reads it. A square the socket took
  // is what the client holds; a channel that was told none says so in three nulls rather than
  // by leaving the key out, because the absence is the state an operator is looking for.
  assert.deepEqual([driver.viewX, driver.viewZ, driver.viewRadius], [3, -7, 4],
    'the square the record carries is the square the row reports')
  assert.deepEqual([spectator.viewX, spectator.viewZ, spectator.viewRadius], [null, null, null],
    'a leg that recorded no square reports the absence of each part, and not a missing key')
})

// #1137: the `monoplayer.frames` row spells the s2c `result` words, and that row is a
// copy of a fact the service owns, so this reads the two together. One direction: a word
// the table can send and the row does not name is a reader who cannot learn it. The other
// direction has no guard because the row's prose repeats the words of other rows too, and
// a word it names and the code stopped sending is a removal somebody sees in a query.
// The one row that describes `monoplayer.frames`. Both cases below read it, so the lookup is
// made once: a row the page renames is one finding, not two.
function framesRow () {
  const row = TELEMETRY.split('\n').find(line => line.startsWith('| `monoplayer.frames`'))
  assert.ok(row, 'docs/telemetry.md still has a monoplayer.frames row')
  return row
}

test('#1137 the frames row names every s2c result word the service can send', () => {
  const row = framesRow()
  for (const word of new Set([...Object.values(S2C_FRAME_RESULT), 'ignored'])) {
    assert.ok(row.includes('`' + word + '`'),
      'the monoplayer.frames row names `' + word + '`, which src/service/monoplayer.js can send')
  }
})

// #1149: a `per_leg` frame is one decision with one word, and the four frames under it meet
// four different fates. So the row has to say what happened to each of them, and this case
// reads the word off the table and the frames off the policy's own set rather than keeping a
// second list here. The word is read against `forwarded` too, because that is the defect this
// ticket is: a word naming a delivery the router never made.
test('#1149 the frames row names what happened to each per_leg frame', () => {
  const row = framesRow()

  const word = S2C_FRAME_RESULT[DECISION.PER_LEG]
  assert.ok(typeof word === 'string' && word.length > 0,
    'the per_leg decision has a word in src/service/monoplayer.js, and this case reads it from there')
  assert.notEqual(word, 'forwarded',
    'the per_leg decision is not `forwarded`: the router relays none of its frames, and a word saying ' +
      'it did is the delivery #1137 fixed one decision over')
  assert.ok(row.includes('`' + word + '`'),
    'the monoplayer.frames row names `' + word + '`, which is the word the per_leg decision carries')

  // The four names: a row that states the word and not the frames it covers is one an operator
  // cannot read. What happened to each is prose this case does not parse, because a guard that
  // read English would be a guard that lies about what it checked (test/tooling/product-core-map.test.js).
  for (const name of PLAY_PER_LEG) {
    assert.ok(row.includes('`' + name + '`'),
      'the monoplayer.frames row names `' + name + '`, one of the frames PLAY_PER_LEG holds ' +
        '(src/core/clientbound-policy.js). The four meet different fates, so the word alone does not ' +
        'say what happened to it')
  }
})

test('docs/ quote the value once, so a reader has one place to check it', () => {
  const hits = []
  for (const file of docFiles()) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (line.includes('aggregationTemporality')) hits.push(path.relative(ROOT, file) + ':' + (index + 1))
    })
  }
  assert.equal(hits.length, 1, 'docs/ quote aggregationTemporality once, found ' + hits.join(', '))
})

// #1143: a withhold is a fact the leg counted and no page named, so the five numbers behind
// it were readable only by someone who already knew the leg's field names. The counters come
// from the leg's own table (WITHHELD_REASONS), so a fourth reason fails here until the page
// names its counter, and a rename fails here rather than in an operator's query.
//
// The two maps beside them have no table: the leg keeps them by name, and this case pins the
// name in the page and in the file that keeps it. What the counters cannot say — which channel
// a frame was withheld from — is the journal's, and the page says so where it describes the
// square: the channels[].viewX row points at the f2c record for the per-channel answer.
test('#1143 the page names every withhold counter the leg keeps, and the two maps beside them', () => {
  // Every field the page documents under the heartbeat's front group, read by the parser the
  // channel guard above reads, so a name in another column is not one of these.
  const documented = new Set(documentedFields(TELEMETRY, 'front.'))

  const counters = [...new Set(Object.values(WITHHELD_REASONS).map(rule => rule.counter))]
  assert.ok(counters.length >= 3, 'the leg counts a withhold under more than one counter')
  for (const counter of counters) {
    assert.ok(documented.has(counter),
      'docs/telemetry.md does not document front.' + counter + ', which src/legs/live-front.js counts: ' +
        'add it to the front group\'s table, and say which frames it covers')
    // The table names the counter and the metrics object declares it; the increment is the
    // table lookup below, so a counter renamed in one of the two fails here rather than
    // counting nothing.
    assert.ok(LIVE_FRONT.includes(counter + ': 0'),
      'src/legs/live-front.js does not declare ' + counter + ' in its metrics object')
  }
  assert.ok(LIVE_FRONT.includes('metrics[rule.counter]++'),
    'the leg increments the counter its own table names, which is what makes that table the set')

  // The two maps, by the name the leg keeps them under and the heartbeat publishes.
  for (const map of ['clientWithheldByName', 'spectatorDroppedByName']) {
    assert.ok(LIVE_FRONT.includes(map), 'src/legs/live-front.js keeps ' + map)
    assert.ok(documented.has(map), 'docs/telemetry.md does not document front.' + map + ', which the heartbeat publishes')
  }

  // The counters reach the heartbeat with no sampler of their own: the front group is the
  // leg's whole metrics object, which is why the page is the only place left to state them.
  assert.match(START_LIVE, /front: front\.metrics/,
    'the heartbeat publishes the front leg metrics object, so every counter in it is on the front group')
})

// #1182: the whole front group, in both directions. #1161's case below reads one prefix of the
// leg's literal against the one row that names refusals, and its comment used to say why it
// asked for no more: the counters the page was missing were documented nowhere, so a case that
// asked for all of them would have been red for a reason that was not #1161's. This is the case
// that asks, and the rows those counters needed landed with it. The two cases ask different
// things and both stay. This one is about a counter being on the page at all. #1161's is about a
// clientbound counter sitting in the row whose subject it belongs to.
//
// The readers are the shared ones (#1186). literalNames splits the leg's literal at its own
// depth, which is the only way to read a metrics object written on one line. documentedFields
// reads the page's Field column, so a name in the Meaning column is not a field and a sibling
// spelled `.spectatorModeWithheld` belongs to the row above it.
//
// A map is spelled with a trailing `.*` on the page, because its keys are a set and not a field
// this table can list: `front.pickerRefusalsByReason.*` is that one field's keys. The suffix
// comes off before the comparison, so the field name is what the two sets share. A row that
// wrote the suffix over a name the leg does not declare still fails below.
//
// A declared name is one this case does not hold the two sets to, and `side` is the set it is
// in and the other is not: `page` for a name the page documents and the literal cannot carry,
// `literal` for a counter kept off the page on purpose (#1182's third criterion). Each carries
// the reason it is not a failure, the way #671's `NOT_A_REASON` states a set it takes off the
// comparison, one page over.
const NOT_A_FIELD = [
  {
    name: 'preAuthExpired',
    side: 'page',
    why: 'the leg\'s metrics getter adds it to a copy of the literal on every read, and ' +
      'test/legs/offline-legs.test.js reads both names off a leg\'s metrics object'
  },
  {
    name: 'preAuthInWindow',
    side: 'page',
    why: 'the same getter: the window is the policy\'s own count, read live, so the leg keeps no copy ' +
      'of it in the literal'
  }
]

test('#1182 the page names every counter in the front leg metrics object, and no name it cannot publish', () => {
  const literal = literalNames(LIVE_FRONT, 'const metrics = {', 'the front leg metrics object in src/legs/live-front.js')
  const pageFields = documentedFields(TELEMETRY, 'front.')
  const excused = side => NOT_A_FIELD.filter(entry => entry.side === side).map(entry => entry.name)
  const onThePage = [...new Set(pageFields.map(name => name.replace(/\.\*$/, '')))]
  // Named once, so a message about one of something reads as a sentence and not as a list.
  const one = (list, single, many) => (list.length === 1 ? single : many)

  // A floor on each side, so a reader that stopped matching a file would fail here rather than
  // compare two lists it read as empty.
  assert.ok(literal.length > 0, 'src/legs/live-front.js declares its counters in the metrics literal')
  assert.ok(onThePage.length > 0, 'docs/telemetry.md documents the heartbeat\'s front group as a table')

  // Every field of the literal is a field of the page. The heartbeat publishes the literal whole
  // (`front: front.metrics`, src/service/start-live.js), so a name here that a reader cannot look
  // up is a number an operator will misread. This is the direction #1182 found broken.
  const published = literal.filter(name => !excused('literal').includes(name))
  const documented = onThePage.filter(name => !excused('page').includes(name))
  const missing = published.filter(name => !documented.includes(name))
  assert.deepEqual(missing, [],
    'src/legs/live-front.js counts ' + missing.join(', ') + ', the heartbeat publishes ' +
      one(missing, 'it', 'them') + ' as front.' + missing.join(', front.') + ', and docs/telemetry.md\'s ' +
      'front group names none of ' + one(missing, 'it', 'them') + ': add ' +
      one(missing, 'a row', 'a row each') + ' saying what it counts')

  // And nothing the page calls a field is a name the leg cannot publish. A name here is a reader
  // sent looking for a counter that no heartbeat carries.
  const unknown = documented.filter(name => !literal.includes(name))
  assert.deepEqual(unknown, [],
    'docs/telemetry.md\'s front group names front.' + unknown.join(', front.') + ', and ' +
      'src/legs/live-front.js publishes no such field: delete ' +
      one(unknown, 'the name', 'the names') + ' from that row, or add the field the leg declares')

  // A declared name is a claim about one set, and that set still has to hold it. An entry whose
  // name left its set excuses nothing, and its reason would outlive the defect it was written
  // for (test/tooling/declared-gap.test.js states the rule for declared lists).
  const stale = NOT_A_FIELD.filter(entry => !(entry.side === 'page' ? onThePage : literal).includes(entry.name))
  assert.deepEqual(stale.map(entry => entry.name + ' (' + entry.why + ')'), [],
    'this case declares ' + stale.map(entry => entry.name).join(', ') + ' and the ' +
      one(stale, 'set it names no longer holds it', 'sets they name no longer hold them') +
      ': delete ' + one(stale, 'the declaration', 'the declarations') + ', or restore ' +
      one(stale, 'the row', 'the rows') + ' it excused')
})

// #1161: the clientbound refusals have one row, and one of the counters in that row's subject
// was on the heartbeat and on no page. `front.clientboundMetaMissing` (#1151) counts a raw write
// that names no state or no frame: the leg refuses it before the funnel, so it is a clientbound
// refusal like the socket one beside it, and #1151's review found it twice as a documented record
// field with no definition. The set is the leg's own metrics literal, split here because it is
// written on one line, so a third `clientbound` counter fails until the row names it — and every
// name the row does carry has to be a counter the leg declares.
//
// The row is not held to the whole metrics object, because #1182's case above asks that question:
// whether a counter is on the page at all. This one asks the narrower thing that case cannot, which
// is where a clientbound counter belongs. A `clientbound` counter documented on the picker's row
// passes the whole-object case, because it is documented, and fails here, because the row that
// names refusals is the one a reader greps for a refused frame.
const CLIENTBOUND_ROW = '| `front.policyRefused`'

// #1186: both this case and #1164's read a family through test/support/counter-family.js, so a
// rewrite of the reader is one edit and the two cases cannot disagree about what a field name is.
// The front leg's literal is written on one line, which is this case's own reason to have needed a
// reader that splits a literal's body rather than reading it a line at a time.
function clientboundFamily () {
  return counterFamily({
    source: LIVE_FRONT,
    literal: 'const metrics = {',
    doc: TELEMETRY,
    row: CLIENTBOUND_ROW,
    group: 'front.',
    prefix: 'clientbound',
    what: 'the front leg metrics object in src/legs/live-front.js'
  })
}

test('#1161 the clientbound-refusal row names every clientbound counter the leg keeps', () => {
  // The family both sets, read once: the names the literal declares and the names the row states.
  // The helper throws on a row the page no longer holds, so a renamed row fails here rather than
  // comparing two empty sets.
  const { declared, named } = clientboundFamily()
  assert.ok(declared.length >= 2, 'the leg names its clientbound refusals with one prefix, and this reads ' +
    declared.join(', '))

  const missing = declared.filter(name => !named.includes(name))
  assert.deepEqual(missing, [],
    'src/legs/live-front.js counts ' + missing.join(', ') + ', and docs/telemetry.md\'s clientbound-refusal ' +
      'row omits ' + (missing.length === 1 ? 'it' : 'them') + ': add ' +
      (missing.length === 1 ? 'it' : 'them') + ' to that row\'s Field column, and say what it counts')

  const notDeclared = named.filter(name => !declared.includes(name))
  assert.deepEqual(notDeclared, [],
    'docs/telemetry.md\'s clientbound-refusal row names front.' + notDeclared.join(', front.') +
      ', and src/legs/live-front.js declares no such counter: delete ' +
      (notDeclared.length === 1 ? 'it' : 'them') + ' from that row, or add the counter the record writes')
})

// #1143: the page spends a table on the three path words, and the writer keeps the set
// (CHANNEL_WRITE_PATHS). Both directions, as the counters above are held: a fourth path in
// code leaves the page saying three, and a row the code cannot write is a reader looking for
// a word nothing sends.
test('#1143 the page names every one of the three write paths, and no other', () => {
  const heading = '\n### The frames the proxy wrote to a client\n'
  const at = TELEMETRY.indexOf(heading)
  assert.notEqual(at, -1, 'docs/telemetry.md documents the records the front leg writes')
  const next = TELEMETRY.indexOf('\n### ', at + 1)
  const section = TELEMETRY.slice(at, next === -1 ? TELEMETRY.length : next)

  const cells = line => line.split('|').map(cell => cell.trim())
  const words = section.split('\n')
    .filter(line => /^\| `[a-z_]+` \|/.test(line))
    .map(line => cells(line)[1].replaceAll('`', ''))

  assert.ok(words.length >= 3, 'the section names its paths in a table, in backticks')
  const missing = [...CHANNEL_WRITE_PATHS].filter(word => !words.includes(word))
  assert.deepEqual(missing, [],
    'src/observability/journal.js writes ' + missing.join(', ') + ', and the path table in ' +
      'docs/telemetry.md omits ' + (missing.length === 1 ? 'it' : 'them') + ': add a row saying where those bytes came from')
  const extra = words.filter(word => !CHANNEL_WRITE_PATHS.includes(word))
  assert.deepEqual(extra, [],
    'docs/telemetry.md names ' + extra.join(', ') + ' as a path, and CHANNEL_WRITE_PATHS does not: ' +
      'delete the row, or add the word to the set')
})

// #1164: one held pack written to a client that arrived and one held pack offered to a
// spectator's channel are two events with two causes, so they are two counters with two
// names. One name carried both units: `offerPack` incremented `resourcePacksResent` while
// its own line was `resourcePackOffered`. A held pack resent once at a driver's replay and
// offered twice across two spectator landings then read 3 from the metric, and no `count=3`
// line existed anywhere.
//
// The two namespaces are each one name for one thing, and this case reads both. A counter is
// the metrics family's plural (`resourcePacksHeld`, `.resourcePacksResent`), and a record is
// the pack family's singular (`resourcePackHeld`, `.resourcePackOffered`); `resourcePacksResent`
// is the one pair that shares a spelling, which is why the resend record and the resend counter
// answer one question. Each write therefore raises its own counter, and still emits its own line.
//
// The row and the metrics literal are one set of `resourcePack` names in both directions, so a
// counter the service adds and the page omits fails, and a name the page states that no counter
// answers fails. Every name in the set is also raised somewhere, so a counter the page documents
// and nothing increments is a row that always reads 0.
//
// What it does not read: which function raises the rest of the family. Two of them are raised at
// more than one site (`resourcePacksRelayed`, `resourcePacksWithheld`), so this names only the two
// writes that shared one counter, and holds the others to being raised at all. It reads no prose:
// a guard that parsed English would be a guard that lies about what it checked
// (test/tooling/product-core-map.test.js). The behaviour behind the two names is
// test/service/monoplayer.test.js's and test/service/transfer.test.js's.
const PACK_ROW = '| `metrics.resourcePackAcks`'

// #1186: the same reader #1161's case above calls, with this family's prefix. The literal is read
// at its own depth and the row by the parser test/panel/groups.test.js reads the same table with:
// the Field column only, so a name in the Meaning column is not a field, and a sibling spelled
// `.resourcePacksHeld` is a field of the row it sits in.
function packFamily () {
  return counterFamily({
    source: SERVICE,
    literal: 'const metrics = {',
    doc: TELEMETRY,
    row: PACK_ROW,
    group: 'metrics.',
    prefix: 'resourcePack',
    what: 'the metrics object in src/service/monoplayer.js'
  })
}

test('#1164 the pack row and the pack counters are one set, and the two writes that shared a name no longer do', () => {
  // The row is the helper's to find and its absence is the helper's throw, the same read the case
  // above makes, so neither case can pass on a row that moved.
  const { declared, named } = packFamily()
  assert.ok(declared.length >= 10, 'the service declares the pack counter family, and this reads ' +
    declared.join(', '))

  const missing = declared.filter(name => !named.includes(name))
  assert.deepEqual(missing, [],
    'src/service/monoplayer.js counts ' + missing.join(', ') + ', and docs/telemetry.md\'s pack row ' +
      'omits ' + (missing.length === 1 ? 'it' : 'them') + ': add ' +
      (missing.length === 1 ? 'it' : 'each') + ' to that row, with the sentence that says what it counts')

  const notDeclared = named.filter(name => !declared.includes(name))
  assert.deepEqual(notDeclared, [],
    'docs/telemetry.md\'s pack row names ' + notDeclared.join(', ') + ', and src/service/monoplayer.js ' +
      'declares no such counter: delete ' + (notDeclared.length === 1 ? 'it' : 'them') +
      ' from that row, or add the counter the write increments')

  // A counter nothing raises is a row that reads 0 for the life of the process. The reader is
  // proved on a name the service does raise first, so the silence below is a fact about the
  // literal and not a regex that stopped matching.
  const raises = name => new RegExp('metrics\\.' + name + '\\s*(?:\\+\\+|\\+=)').test(SERVICE)
  assert.ok(raises('resourcePackAcks'),
    'the reader finds the increment of a counter this file can see, so a name it reports as unraised ' +
      'is one nothing raises rather than one this regex missed')
  const unraised = declared.filter(name => !raises(name))
  assert.deepEqual(unraised, [],
    'src/service/monoplayer.js declares ' + unraised.join(', ') + ' and no write raises ' +
      (unraised.length === 1 ? 'it' : 'them') + ': delete the counter, or count the write it names')

  // Each write, the counter it raises, and the record it emits: the counter is the one event
  // this write counts, and the pair is why a lane offering a pack to three spectators and a lane
  // resending three packs to one client no longer read the same number.
  const PACK_WRITES = [
    { fn: 'resendPendingPacks', counter: 'resourcePacksResent', line: 'resourcePacksResent' },
    { fn: 'offerPack', counter: 'resourcePacksOffered', line: 'resourcePackOffered' }
  ]
  for (const writer of PACK_WRITES) {
    const body = functionBody(SERVICE, writer.fn)
    const increments = [...new Set([...body.matchAll(/metrics\.([A-Za-z][A-Za-z0-9_]*)\s*(?:\+\+|\+=)/g)]
      .map(match => match[1]))]
    assert.deepEqual(increments, [writer.counter],
      writer.fn + ' counts ' + (increments.length === 0 ? 'nothing' : increments.join(', ')) +
        ' on the metrics object, and ' + writer.counter + ' is one event with one cause. One name for two ' +
        'events is a number a reader cannot divide: give each write its own counter (#1164)')
    assert.ok(body.includes("log('" + writer.line + "'"),
      writer.fn + ' still emits ' + writer.line + ' for the pack it counted, so a reader of the record and ' +
        'a reader of the counter can be told what the other one saw')
  }
})
