// The words a picker row can say, and every surface that states them (#1222).
//
// A row's state word is claimed, unclaimed, available, down or connecting. #1209 introduced four of
// them, #1224 settled which fact gives which word, and #1223 added the fifth: the body this lane is
// still bringing up. The home is PICKER_ROW_STATES in src/core/picker.js, and
// pickerRowForBody there decides a row's word. Three pages and the driver's parser state the set again.
//
// This file holds each of them to the home, in both directions: a word the home declares and a surface
// leaves out is a finding, and a word a surface states and the home does not is a finding too.
// `surfaces()` below is the one list of them, each entry with the sentence its surface states the set
// in, so a fifth surface is one entry there and no prose to keep in step. test/core/picker.test.js holds
// the home to the words the decision function can emit.
//
// The direction that reaches a lane is the second one. A parser narrowed to a word the front no longer
// writes reports "no button label holds ... with the state ...". That blames the lane, on a run that
// costs a gate lane and a real client, while nothing about the picker is wrong. tools/driver/README.md
// names a word in an example rather than stating the set, so it is held one way: a word it names has to
// be one a row can read.
//
// Why the surfaces are read as text rather than imported. Three of them are prose. The fourth is a regex
// literal and a default, in a file this ticket's fence did not open; #1227 is the ticket that would have
// it build both from the list. This is #1183's shape: the matcher written to the sentence as it is
// written, and the count imported from the module that owns it. A phrase that moves fails with the
// repair, which is what reading it as written is for.
//
// What this cannot read, and why it is not pretended otherwise:
//
//   - a sentence elsewhere that uses one of the words in passing is prose about one row, not a statement
//     of the set. docs/product-core.md says a row the lane holds no session on "is available" in two more,
//     and deploy/driver/README.md's runbook says "down" about a task in half a page of it. A guard over
//     those fails on an English sentence, and it cannot tell a reader what the set is;
//   - src/ladder/loopback.js asserts the labels a real client drew (" - unclaimed, 1 watching"), and
//     docs/testing-ladder.md quotes what a run measured. Those are witnesses and records, not statements
//     of the vocabulary: an assertion that built its expected label from pickerLabel would be true by
//     construction and would measure nothing. They stay spelled, and this file leaves them alone. A
//     rename reaches them as a red rung, which is the failure #1224 had and the right one;
//   - the parser's --state takes any string, so a typo is a lane disagreement rather than a refusal.
//     Refusing it is a change to the parser, which this ticket does not make;
//   - a default state word written in a shape parserDefaults does not know is not counted. The four it does
//     know are read, each throws when its shape moves, and a new one in a sixth shape is the gap #1227's
//     work would close by reading one list instead.
//
// Why test/tooling/ rather than test/core/, which the area rule would name: the words are a claim the
// repo makes about itself in its own pages, and this directory holds those guards (AGENTS.md, "Where a
// fact lives"). The technique is test/tooling/transparency-skin-fields.test.js's, and the closest reader
// is test/observability/telemetry-doc.test.js's PICK_VERBS case, which holds a page's parenthetical to a
// module's list in both directions.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PICKER_ROW_STATES } from '../../src/core/picker.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')

const HOME = 'src/core/picker.js'
const PRODUCT_CORE = 'docs/product-core.md'
const GLOSSARY = 'GLOSSARY.md'
const RUNBOOK = 'deploy/driver/README.md'
const PARSER = 'tools/driver/picker-read.mjs'
const DRIVER_RUNBOOK = 'tools/driver/README.md'
const GUARD = 'test/tooling/picker-states.test.js'

// The words a sentence states, however it joins them: with commas, with "and", or with "or" before the
// last one. The Oxford comma is docs/product-core.md's and no comma at all is GLOSSARY.md's, so the split
// takes both rather than asking either page to write the other's sentence.
function statedWords (text) {
  return text.split(/,\s*(?:or\s+|and\s+)?|\s+(?:or|and)\s+/)
    .map(word => word.replace(/`/g, '').trim())
    .filter(word => word !== '')
}

// docs/product-core.md: the bullet that declares the set. It is flattened first, because a claim wraps
// across lines in the source and the parenthetical is read across two of them.
function productCoreWords (page) {
  const needle = 'A row says what a chooser needs'
  const flat = text => text.replace(/\s+/g, ' ')
  const found = page.split(/(?=^- )/m).filter(block => block.startsWith('- ') && flat(block).includes(needle))
  assert.equal(found.length, 1, PRODUCT_CORE + ' carries exactly one bullet naming "' + needle + '", and this ' +
    'file reads the set out of it: found ' + found.length + '. Restore the bullet, or move the claim and this ' +
    'file together')
  const match = flat(found[0]).match(/the body's state \(([^)]*)\)/)
  assert.ok(match !== null, PRODUCT_CORE + "'s row bullet no longer states the words as \"the body's state " +
    '(a, b, c, or d)": this file reads that parenthetical, so restore the phrasing or teach ' + GUARD +
    ' the one it uses now')
  return statedWords(match[1])
}

// GLOSSARY.md: the **Picker** entry, and its one sentence stating the set.
function glossaryWords (glossary) {
  const at = glossary.indexOf('**Picker**:')
  assert.notEqual(at, -1, GLOSSARY + ' carries a **Picker** entry, and this file reads the set out of it')
  // The entry runs to the next entry's heading. An _Avoid_ line would be a second end to read, and it is
  // not what bounds an entry: the next term in bold is.
  const next = glossary.indexOf('\n**', at + 1)
  const entry = glossary.slice(at, next === -1 ? glossary.length : next)
  const match = entry.match(/An entry's state word is ([^.]*)\./)
  assert.ok(match !== null, GLOSSARY + "'s **Picker** entry no longer says \"An entry's state word is a, b, c " +
    'or d": this file reads that sentence, so restore the phrasing or teach ' + GUARD + ' the one it uses now')
  return statedWords(match[1])
}

// deploy/driver/README.md: the paragraph that says what a row reads. It runs from "A row reads" to the
// parenthetical naming the rule, which is where the words end and the pointer begins.
function runbookWords (readme) {
  const open = readme.indexOf('A row reads ')
  assert.notEqual(open, -1, RUNBOOK + ' states what a row reads ("A row reads its first word ..."), and this ' +
    'file reads the set out of that paragraph: restore the phrase or teach ' + GUARD + ' the one it uses now')
  const close = readme.indexOf('(', open)
  assert.notEqual(close, -1, RUNBOOK + "'s \"A row reads\" paragraph ends by naming the rule that decides a " +
    "row's word, in parentheses: this file reads the words before that parenthesis")
  const words = [...readme.slice(open, close).matchAll(/`([a-z]+)`/g)].map(match => match[1])
  assert.ok(words.length > 0, RUNBOOK + "'s \"A row reads\" paragraph names the words in backticks, one per " +
    'state: this file reads them, and it read none')
  return words
}

// tools/driver/picker-read.mjs: the alternation stateOfLabel narrows a label to one word. It is the
// parser's own copy of the set, and the copy that fails at the wrong end.
function parserAlternationWords (source) {
  const match = source.match(/ - \(([a-z|]+)\)\\b/)
  assert.ok(match !== null, PARSER + " spells stateOfLabel's alternation as \" - (a|b|c|d)\\b\", and this file " +
    'reads the words out of it: restore the shape or teach ' + GUARD + ' the one it uses now')
  return match[1].split('|')
}

// The words picker-read.mjs names as a default, one entry per place: the two the runner holds
// (judgeLevelOne's argument and parseArgs's option) and the two the usage block prints. A default is not a
// statement of the set, so the case below holds the one direction that matters: a default word the home no
// longer declares is a run that asks every row to read a word no row can read.
function parserDefaults (source) {
  const at = (pattern, where) => {
    const match = source.match(pattern)
    assert.ok(match !== null, PARSER + ' names the default state word ' + where + ', and this file reads it: ' +
      'restore it, or teach ' + GUARD + ' where it lives now')
    return { where, word: match[1] }
  }
  return [
    at(/state = '([a-z]+)'/, "in judgeLevelOne's argument"),
    at(/state: '([a-z]+)'/, "in the runner's request (\"state: '...'\")"),
    at(/\[--state ([a-z]+)\]/, "in the usage block's synopsis (\"[--state ...]\")"),
    at(/\(default ([a-z]+):/, "in the usage block's --state line (\"(default ...:\")")
  ]
}

// A surface that uses a word rather than stating the set: tools/driver/README.md's example command names
// one as --state's argument, and a word there asks a real run for a row reading something no row reads.
function driverRunbookWords (readme) {
  const words = [...readme.matchAll(/--state ([a-z]+)/g)].map(match => match[1])
  assert.ok(words.length > 0, DRIVER_RUNBOOK + ' runs picker-read.mjs with --state, and this file reads the ' +
    'word it passes: restore the example or teach ' + GUARD + ' where it lives now')
  return words
}

// The four surfaces that state the set, each read through the phrase that states it. Built from a text per
// surface, so the fixtures below feed each one an edit of the real tree and the same matchers read both.
function surfaces ({ productCore = read(PRODUCT_CORE), glossary = read(GLOSSARY), runbook = read(RUNBOOK),
  parser = read(PARSER) } = {}) {
  return [
    { name: PRODUCT_CORE + "'s \"A row says what a chooser needs\" bullet", words: productCoreWords(productCore) },
    { name: GLOSSARY + "'s **Picker** entry", words: glossaryWords(glossary) },
    { name: RUNBOOK + "'s \"A row reads\" paragraph", words: runbookWords(runbook) },
    { name: PARSER + "'s stateOfLabel alternation", words: parserAlternationWords(parser) }
  ]
}

// What one surface and the home disagree about, one sentence per repair. The direction is in the sentence,
// because the two ask for different edits: a surface that lost a word gets one added, and a surface that
// gained one promises a state the front never writes.
function disagreement (declared, { name, words }) {
  const missing = declared.filter(word => !words.includes(word))
  const extra = words.filter(word => !declared.includes(word))
  return [
    ...missing.map(word => name + " does not name '" + word + "', and " + HOME + "'s PICKER_ROW_STATES does: " +
      'name it there, with what it means for a row, or take it out of the declaration and out of every ' +
      'surface that states it'),
    ...extra.map(word => name + " names '" + word + "', and " + HOME + "'s PICKER_ROW_STATES does not: a row " +
      'cannot read that word, so the surface promises a state the front never writes. Rename it in the ' +
      'surface, or declare it in ' + HOME + ' and name it in every other surface too')
  ]
}

// The whole tree, one sentence per surface and word, so a failure names both.
const driftedSurfaces = (declared, found = surfaces()) => found.flatMap(one => disagreement(declared, one))

test('#1222 every surface states the words a picker row can say, in both directions', () => {
  // Both sides read, or a tree that lost a page would leave the list below holding nothing and passing:
  // the matchers throw on a surface they cannot read, and this holds the set itself.
  assert.ok(PICKER_ROW_STATES.length > 0, HOME + ' declares the words a picker row can say, in PICKER_ROW_STATES')
  assert.deepEqual(PICKER_ROW_STATES, [...new Set(PICKER_ROW_STATES)], HOME + "'s PICKER_ROW_STATES names no word twice")
  for (const { name, words } of surfaces()) assert.ok(words.length > 0, name + ' states at least one word')

  assert.deepEqual(driftedSurfaces(PICKER_ROW_STATES), [],
    'a word a picker row can say is stated in ' + HOME + ' and in the surfaces above, and they disagree')
})

// The default and example words that name something no row can read, one sentence per repair. Held one way:
// a default is not a statement of the set, and the set's own both-directions case is above.
function strayUses (defaults, uses) {
  const named = [
    ...defaults.map(({ where, word }) => ({ where: PARSER + ' defaults to ' + word + ', ' + where, word })),
    ...uses.map(word => ({ where: DRIVER_RUNBOOK + ' runs --state ' + word, word }))
  ]
  return named.filter(({ word }) => !PICKER_ROW_STATES.includes(word))
    .map(({ where, word }) => where + ", and '" + word + "' is not a word a row can read")
}

test('#1222 a run that asks a row for a state word asks for one the home declares', () => {
  // Every place parserDefaults knows about throws when its shape moves, so the count is not asserted: what
  // this case holds is each word it read. A fifth default written in a shape this file does not know is a
  // blind spot the header names.
  const defaults = parserDefaults(read(PARSER))
  assert.deepEqual(strayUses(defaults, driverRunbookWords(read(DRIVER_RUNBOOK))), [],
    PARSER + ' and ' + DRIVER_RUNBOOK + ' name a default state word ' + HOME + ' does not declare: a run would ' +
    'ask every row to read a word the front never writes, and report the lane. Name one of PICKER_ROW_STATES, or ' +
    'declare the word the run needs')
})

// ---------------------------------------------------------------------------
// The comparison, on the tree and on edits of it
// ---------------------------------------------------------------------------

const PRODUCT_CORE_REAL = read(PRODUCT_CORE)
const GLOSSARY_REAL = read(GLOSSARY)
const RUNBOOK_REAL = read(RUNBOOK)
const PARSER_REAL = read(PARSER)

// A word removed from, or put into, the one sentence a surface states the set in. Each phrase edited here
// is the phrase its matcher reads, so a surface that rewrote that phrase throws above rather than passing
// quietly.
const replaced = (text, from, to) => {
  assert.ok(text.includes(from), 'the fixture edits "' + from + '", which the tree still states')
  return text.replace(from, to)
}

test('#1222 a surface that lost a word is named with it, and so is a surface that gained one', () => {
  // The tree agrees, or every finding below would be about the tree instead of the fixture: the case above
  // is the tree's, and this one is the matcher's.
  assert.deepEqual(driftedSurfaces(PICKER_ROW_STATES), [])

  const missing = driftedSurfaces(PICKER_ROW_STATES, surfaces({
    productCore: replaced(PRODUCT_CORE_REAL, '(claimed, unclaimed, available, down, or connecting)',
      '(claimed, unclaimed, available, down)')
  }))
  assert.equal(missing.length, 1, 'one word left one surface: ' + missing.join(' | '))
  assert.match(missing[0], /^docs\/product-core\.md's "A row says what a chooser needs" bullet does not name 'connecting'/)
  assert.match(missing[0], /and src\/core\/picker\.js's PICKER_ROW_STATES does: name it there/)

  const extra = driftedSurfaces(PICKER_ROW_STATES, surfaces({
    glossary: replaced(GLOSSARY_REAL, 'claimed, unclaimed, available, down or connecting',
      'claimed, unclaimed, available, down, connecting or pending')
  }))
  assert.equal(extra.length, 1, 'one word joined one surface: ' + extra.join(' | '))
  assert.match(extra[0], /^GLOSSARY\.md's \*\*Picker\*\* entry names 'pending', and src\/core\/picker\.js's/)
  assert.match(extra[0], /a row cannot read that word/)

  const runbook = driftedSurfaces(PICKER_ROW_STATES, surfaces({
    runbook: replaced(RUNBOOK_REAL, '`down` when nothing can enter it now',
      '`offline` when nothing can enter it now')
  }))
  assert.equal(runbook.length, 2, 'a word swapped is one surface missing one word and naming another: ' +
    runbook.join(' | '))
  assert.match(runbook[0], /deploy\/driver\/README\.md's "A row reads" paragraph does not name 'down'/)
  assert.match(runbook[1], /paragraph names 'offline'/)

  // The parser is the surface that fails at the wrong end: a word it stops carrying reports "no button
  // label holds ..." on a rung that costs a lane, and nothing about the picker is wrong (#1222).
  const parser = driftedSurfaces(PICKER_ROW_STATES, surfaces({
    parser: replaced(PARSER_REAL, '(available|unclaimed|claimed|down|connecting)',
      '(available|unclaimed|claimed|down)')
  }))
  assert.equal(parser.length, 1, 'the parser lost one word: ' + parser.join(' | '))
  assert.match(parser[0], /^tools\/driver\/picker-read\.mjs's stateOfLabel alternation does not name 'connecting'/)

  // Two surfaces at once, so a reader sees the walk name each one instead of stopping at the first.
  const both = driftedSurfaces(PICKER_ROW_STATES, surfaces({
    productCore: replaced(PRODUCT_CORE_REAL, '(claimed, unclaimed, available, down, or connecting)',
      '(claimed, unclaimed, available, down, connecting, or reserved)'),
    runbook: replaced(RUNBOOK_REAL, '`available` before anything dialled',
      '`free` before anything dialled')
  }))
  assert.equal(both.length, 3, 'two surfaces, three words: ' + both.join(' | '))

  // A declaration that gains a word is the same walk with the other list, and it is the red #1223 asked
  // to see: one word PICKER_ROW_STATES gains and no surface states, one finding per surface.
  const extended = driftedSurfaces([...PICKER_ROW_STATES, 'reserved'])
  assert.equal(extended.length, 4, 'a word the declaration gains is one finding per surface: ' + extended.join(' | '))
  for (const line of extended) assert.match(line, /does not name 'reserved'/)
  assert.deepEqual(extended.map(line => line.split(' does not name')[0]).sort(), [
    PRODUCT_CORE + "'s \"A row says what a chooser needs\" bullet",
    GLOSSARY + "'s **Picker** entry",
    RUNBOOK + "'s \"A row reads\" paragraph",
    PARSER + "'s stateOfLabel alternation"
  ].sort())
})

test('#1222 a default word no row can read is named with the place it is written', () => {
  // The tree agrees, and this is the matcher's half: a default the tree would not accept is caught by the
  // same walk, with the place it is written named, so a reader edits that line and not the runner.
  assert.deepEqual(strayUses(parserDefaults(PARSER_REAL), driverRunbookWords(read(DRIVER_RUNBOOK))), [])
  const stray = strayUses(
    parserDefaults(PARSER_REAL.replace("state = 'available'", "state = 'closed'")),
    driverRunbookWords(read(DRIVER_RUNBOOK))
  )
  assert.equal(stray.length, 1, 'one default, one finding: ' + stray.join(' | '))
  assert.match(stray[0], /^tools\/driver\/picker-read\.mjs defaults to closed, in judgeLevelOne's argument, and 'closed' is not a word a row can read/)
})

test('#1222 a surface whose sentence moved is a throw naming it, not a comparison holding nothing', () => {
  assert.throws(() => surfaces({
    productCore: PRODUCT_CORE_REAL.replace('A row says what a chooser needs', 'A row says what a chooser wants')
  }), /docs\/product-core\.md carries exactly one bullet naming "A row says what a chooser needs"/)
  assert.throws(() => surfaces({ glossary: GLOSSARY_REAL.replace('**Picker**:', '**Chooser**:') }),
    /GLOSSARY\.md carries a \*\*Picker\*\* entry/)
  assert.throws(() => surfaces({
    glossary: GLOSSARY_REAL.replace("An entry's state word is claimed, unclaimed, available, down or connecting.", 'An entry reads one word.')
  }), /GLOSSARY\.md's \*\*Picker\*\* entry no longer says/)
  assert.throws(() => surfaces({ runbook: RUNBOOK_REAL.replace('A row reads ', 'A row shows ') }),
    /deploy\/driver\/README\.md states what a row reads/)
  assert.throws(() => surfaces({
    parser: PARSER_REAL.replace(" - (available|unclaimed|claimed|down|connecting)\\b", ' - available')
  }), /picker-read\.mjs spells stateOfLabel's alternation/)
  assert.throws(() => parserDefaults(PARSER_REAL.replace("state: 'available',", 'state: defaultRowState,')),
    /names the default state word in the runner's request/)
  assert.throws(() => driverRunbookWords('# no example here'),
    /tools\/driver\/README\.md runs picker-read\.mjs with --state/)
})
