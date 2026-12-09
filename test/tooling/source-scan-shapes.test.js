// The cases for test/support/source-scan.js, on sources written for the case (#1001). Every
// guard that reads a source file as text imports this module. Until this file, the only source
// it was handed on purpose was the payload reader's, in
// test/tooling/source-scan-home.test.js (#999). Every other call in test/ passed the text of a
// file the repo ships, so a refusal was asserted through whatever those files happen to
// contain and a shape no file carries today is a rule nobody tests. #849 and #863 built the
// module, #961 gave the manifest reader its own documents, and this is the same gap one
// module over.
//
// The refusals of blockSpan, blockAfter, signatureSpan and callSpans are cased below, each on
// a small source written for it and each asserted by its message. The REFUSALS table is the
// list, and it names the shape each row refuses. The module's other throws belong to
// payloadNames, landed with #999, and test/tooling/source-scan-home.test.js cases them.
// Restating them here would be the second copy #847 exists to prevent.
//
// The accepting side is cased too, one case per export. A scan that refused every source it
// was handed would pass a file of refusals, so each export is handed a source it should read
// and the answer is compared with a literal worked out by hand.
//
// Coverage is by name, not by count (#727, #885). The last case holds the names that ran to
// the module's own export list, so an export added to the module fails here instead of
// shipping uncased, and a case that is deleted, commented out, or never collected fails too.
//
// This file reads no file, and it is not the guard for the tree: a guard that sweeps src/ or
// deploy/ keeps its own cases. One row pins a limit the module's header names rather than
// fixing it. blockSpan counts characters, so a brace inside a string ends the block early,
// and #1037 owns that shape. A fix edits the row.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as scan from '../support/source-scan.js'

const {
  blockSpan, blockAfter, topLevelNames, literalNames, payloadNames, countedSites,
  signatureSpan, functionSpan, functionBody, callSpans, endSites, testTitles
} = scan

// Each export beside the title of the case that reads it. A written list of names would be a
// count of the exports, and a count stays green with the wrong names. The last case compares
// this table against the module's own.
const CASE = {
  blockSpan: 'blockSpan reads the block that opens at an offset',
  blockAfter: 'blockAfter reads the first block at or after a marker',
  topLevelNames: 'topLevelNames reads a literal at its own depth and not a nested literal key',
  literalNames: 'literalNames reads a literal at its own depth in either layout, and refuses a field it cannot name',
  payloadNames: 'payloadNames reads a shorthand payload',
  countedSites: 'countedSites reads every refusal site, and a site spelled around the scan is not one',
  signatureSpan: 'signatureSpan reads a body from the brace that closes the parameter list',
  functionSpan: 'functionSpan finds a function declared at two spaces inside a factory',
  functionBody: 'functionBody answers the body alone',
  callSpans: 'callSpans reads a call whole, its arguments split outside the literals they hold',
  endSites: 'endSites reads every end call and not the definition',
  testTitles: 'testTitles reads a title in any of the three quote styles, and not a computed one'
}

// The exports whose case has run, in run order. node:test runs the cases at one level in the
// order they are declared, so the case at the end reads every name the ones above registered.
// A registration rather than a scan of this file's text, because a scan proves a case is
// mentioned and never that it runs (#710).
const RAN = []

const registers = (name, body) => {
  assert.ok(CASE[name] !== undefined, 'the case table names ' + name)
  test(CASE[name], () => { RAN.push(name); body() })
}

// The two bytes a span answers, checked once so a case that asserts about a body need not
// repeat them.
const braced = (source, span) => {
  assert.equal(source[span.open], '{', 'open is the index of the brace that opens the block')
  assert.equal(source[span.close], '}', 'close is the index of the brace that closes it')
}

// One source per shape below, written for the case. None is a file the repo ships.
const RECORD = [
  'export function make (name) {',
  '  return { name, open }',
  '}'
].join('\n')

registers('blockSpan', () => {
  const span = blockSpan(RECORD, 0, 'the factory')
  braced(RECORD, span)
  assert.equal(span.body, '\n  return { name, open }\n',
    'the body is the text between the braces, and the record it holds sits inside it rather than ending it')

  // #1037's shape, pinned rather than fixed. The walk counts characters, so the brace in the
  // string is the partner it finds and the body stops there. The module's header names the
  // limit. A fix edits this row.
  const QUOTED = "const payload = { reason: 'a } b', puppet: name }"
  const short = blockSpan(QUOTED, 0, 'the payload literal')
  assert.equal(QUOTED[short.close], '}',
    'the partner this reader finds is the one brace that sits inside a string')
  assert.equal(short.body, " reason: 'a ",
    'so the body stops at that brace, which is the short read #1037 owns')
})

registers('blockAfter', () => {
  const span = blockAfter(RECORD, 'return {', 'the returned record')
  braced(RECORD, span)
  assert.equal(span.body, ' name, open ',
    "the block is the first one at or after the marker, so the factory's own brace is not read")
})

const LITERAL = [
  '  account: name,',
  '  skin,',
  '  nested: {',
  '    inner: value',
  '  },',
  '  trailing: true'
].join('\n')

registers('topLevelNames', () => {
  assert.deepEqual(topLevelNames(LITERAL), ['account', 'skin', 'nested', 'trailing'],
    "a field at the literal's own depth is read, and a nested literal contributes its own name and none of its keys")
  assert.deepEqual(topLevelNames('  a: 1, b: 2,'), ['a'],
    'a literal written on one line is one field to this reader, whatever its commas say')
  assert.deepEqual(topLevelNames('  account: name,\n  attached'), ['account'],
    'a shorthand line that closes a multi-line literal carries no comma, so it is not read')
  assert.deepEqual(topLevelNames(''), [],
    'a literal with nothing in it names nothing, which is an answer rather than a refusal')
})

// #1186: the reader the two counter-family cases call. A metrics literal is written both ways
// under src/, so the one-line shape below is the shape this reader exists for; topLevelNames'
// case above pins its own limit on the same text.
const METRICS = [
  'export function makeCore () {',
  '  const metrics = {',
  '    framesCached: 0,',
  '    // #717: a comment beside a counter, with a comma of its own.',
  '    refused: 0,',
  '    byName: {',
  '      chat: 0',
  '    },',
  '    slice: name.slice(0, 100)',
  '  }',
  '  return metrics',
  '}'
].join('\n')

registers('literalNames', () => {
  assert.deepEqual(literalNames(METRICS, 'const metrics = {', 'the metrics literal'),
    ['framesCached', 'refused', 'byName', 'slice'],
    "a field at the literal's own depth is read, a nested literal contributes its own name and " +
      "none of its keys, and a comma inside a comment or a call is not a field")
  assert.deepEqual(literalNames('const metrics = { denied: 0, byReason: {}, allowed: 0 }',
    'const metrics = {', 'the one-line literal'),
  ['denied', 'byReason', 'allowed'],
  'a literal written on one line is read field by field, which is the layout topLevelNames reads as one field')
  assert.deepEqual(literalNames('const metrics = {}', 'const metrics = {', 'the empty literal'), [],
    'a literal with nothing in it names nothing, which is an answer rather than a refusal')

  assert.throws(() => literalNames("const metrics = { 'a-b': 1 }", 'const metrics = {', 'the quoted key'),
    /the quoted key writes a field this reader cannot name: 'a-b': 1/,
    'a key no guard can compare is a throw that names it, not a field read short')
  assert.throws(() => literalNames('const metrics = { ...counters }', 'const metrics = {', 'the spread'),
    /the spread spreads \.\.\.counters/,
    'a spread is a set of names built at run time, so it is refused rather than read as empty')
  assert.throws(() => literalNames(METRICS, 'const other = {', 'the missing literal'),
    /the missing literal is not in the source/,
    'a marker the source does not hold throws, so a case cannot read the file first brace and pass')
})

registers('payloadNames', () => {
  const [shorthand] = callSpans("log('pickerShown', { puppet, reason })", 'log')
  assert.deepEqual(payloadNames(shorthand, 'the payload'), ['puppet', 'reason'],
    'a shorthand field is a field, and its name is the identifier alone')
  // The empty record's [] answer and every shape this reader refuses are cased in
  // test/tooling/source-scan-home.test.js (#999). Restating them here would be the second copy
  // #847 exists to prevent.
})

const SITES = [
  'if (bad) refuseAndCount({',
  "  reason: 'first',",
  "  sentence: 'no'",
  '})',
  'if (worse) refuseAndCount({',
  "  reason: 'second',",
  "  sentence: 'still no'",
  '})'
].join('\n')

registers('countedSites', () => {
  const sites = countedSites(SITES)
  assert.equal(sites.length, 2, 'the source writes two refusal sites, so the reader answers two')
  assert.deepEqual(sites.map(site => site.at), [9, 76],
    'at is the byte each call opens at, worked out from the fixture rather than from the reader')
  assert.match(sites[0].body, /first/)
  assert.match(sites[1].body, /second/)
  assert.deepEqual(countedSites('refuseAndCount ({ reason: 1 })'), [],
    'a site spelled with a space before the object is not read, which is the limit the header names')
})

const DESTRUCTURED = 'function read ({ a, b }) {\n  return a\n}'

registers('signatureSpan', () => {
  const span = signatureSpan(DESTRUCTURED, 'function read (', 'the reader')
  braced(DESTRUCTURED, span)
  assert.equal(span.body, '\n  return a\n',
    'the body is brace matched from the brace that closes the parameter list, never from the one the destructured parameter opens')
})

const FACTORY = [
  'export function makeGuard () {',
  '  function read (source) {',
  '    return source.length',
  '  }',
  '',
  '  function other () {',
  "    return 'other'",
  '  }',
  '}'
].join('\n')

registers('functionSpan', () => {
  const span = functionSpan(FACTORY, 'read')
  assert.equal(span.body, '\n    return source.length\n  ',
    "the body is the declaration's own, and the next declaration is not read into it")
  assert.deepEqual([FACTORY[span.from - 1], FACTORY[span.from + span.body.length]], ['{', '}'],
    'from is the first byte of the body, and the bytes that frame it are the braces a case reads past')
})

registers('functionBody', () => {
  assert.equal(functionBody(FACTORY, 'other'), "\n    return 'other'\n  ",
    'the body alone is the answer, for a case that reads no offset')
})

const CALLS = [
  "log('puppetSkinSent', { account: name, skin: skin.slice(0, 200) })",
  "endConfiguration(client, 'refused', 'the reason')"
].join('\n')

registers('callSpans', () => {
  const [logged] = callSpans(CALLS, 'log')
  assert.equal(CALLS[logged.open], '(')
  assert.equal(CALLS[logged.close], ')')
  assert.deepEqual(logged.args, ["'puppetSkinSent'", '{ account: name, skin: skin.slice(0, 200) }'],
    'the arguments split at the commas outside the literal, so the comma inside skin.slice belongs to its value')
  assert.deepEqual(callSpans("slog('x')\nlog('y')", 'log').map(site => site.args), [["'y'"]],
    'the name is matched as a whole word, so a scan for log does not read slog')
})

const ENDS = [
  'function endConfiguration (client, reason, sentence) {',
  '  client.end(reason)',
  '}',
  "endConfiguration(client, 'refused', 'the front said the puppet is not here')",
  "endConfiguration(client, 'refused', describe(name, reason))"
].join('\n')

registers('endSites', () => {
  assert.deepEqual(endSites(ENDS).map(site => site.args), [
    ['client', "'refused'", "'the front said the puppet is not here'"],
    ['client', "'refused'", 'describe(name, reason)']
  ], 'the definition is filtered out, and the sentence is the last argument whether it is a quoted word or a call')
})

registers('testTitles', () => {
  // A source written for the case: the three quote styles, an escape undone, an indented head, a
  // mention in a comment, and the two openings the reader cannot read. No title under test/ holds
  // most of these shapes today, so each is a rule nobody tested until this row (#980).
  const source = [
    "test('a single-quoted title', () => {})",
    'it("a double-quoted title, with a \\" inside", () => {})',
    'test(`a template-literal title`, () => {})',
    "test('an apostrophe it can\\'t split', () => {})",
    '  test("  an indented head reads the same", () => {})',
    "// test('a title in a comment is not a title')",
    '  test(CASE[name], () => {})',
    "test('a concatenated ' + 'title takes the first fragment', () => {})"
  ].join('\n')
  assert.deepEqual(testTitles(source), [
    'a single-quoted title',
    'a double-quoted title, with a " inside',
    'a template-literal title',
    "an apostrophe it can't split",
    '  an indented head reads the same',
    'a concatenated '
  ], 'each quote style is read with its escape undone, and a mention in a comment or a computed title is not a title')
})

// The seven refusals, each on a source written for it. The message is the refusal's own
// sentence, and it is what a red run reports, so one failure names the shape it was testing.
const REFUSALS = [
  ['blockSpan: an offset before the source',
    () => blockSpan(RECORD, -1, 'the factory body'),
    /the factory body is not there to open a block after/,
    'a negative offset has no brace after it, and the message says which read asked for a block'],
  ['blockSpan: no brace after the offset',
    () => blockSpan('const limit = 1', 0, 'the limit'),
    /the limit has no block to open/,
    'a source with no brace after the offset is a refusal, not an empty body'],
  ['blockSpan: a block that never closes',
    () => blockSpan('const limit = { value: 1', 0, 'the limit'),
    /the block of the limit never closes/,
    'a block that opens and never closes is a refusal, not a body that runs to the end of the source'],
  ['blockAfter: a marker the source does not hold',
    () => blockAfter(RECORD, 'class Limit', 'the limit class'),
    /the limit class is not in the source/,
    "a marker that is absent is a refusal, so a case cannot read the file's first brace by accident"],
  ['signatureSpan: a signature the source does not hold',
    () => signatureSpan(RECORD, 'function write (', 'the writer'),
    /the writer is not in the source/,
    'a signature that is absent is a refusal that names what the reader looked for'],
  ['signatureSpan: no body brace after the signature',
    () => signatureSpan('function write (', 'function write (', 'the writer'),
    /no body brace for the writer/,
    'a signature with no body brace after it is a refusal, not the rest of the source read as a body'],
  ['callSpans: a call that never closes its arguments',
    () => callSpans("log('never closes'", 'log'),
    /the log call at byte 0 never closes its arguments/,
    'a call that never closes is a refusal, and the message names the byte it opened at']
]

for (const [name, call, message, why] of REFUSALS) {
  test('refuses ' + name, () => { assert.throws(call, message, why) })
}

// Last, so it reads every case above it. An export the module gains fails here until it has a
// case, and a case that is deleted, commented out, or never collected is a name that never ran.
test('every export of the scanner has a case, and that case ran', () => {
  assert.deepEqual(Object.keys(CASE).sort(), Object.keys(scan).sort(),
    'the case table names every export the module publishes, so a stale name fails here too')
  assert.deepEqual(RAN.slice().sort(), Object.keys(scan).sort(),
    'and every one of those cases ran, so a case that is deleted, commented out, or never collected fails too')
})
