// A verdict page is a record, and it says so (#404). testdata/ holds the dated
// pages: evidence of the run that took them, with numbers that were true of that
// run. Nothing on a page stopped a reader treating one as current documentation,
// and the first edit a well-meaning reader makes is to "correct" a number to
// today's. So each page opens with a header naming it a record, and this file
// fails when a page loses that header.
//
// It reads the header, and nothing below it. A record's numbers are its own: a
// guard that compared them to a report, or to the clock, would send a reader to
// update history, which is the defect the header exists to prevent.
//
// The header's own rules are cased below on documents written here, because the
// tree writes neither shape: a summary above the header leaves the page with none,
// and a page with no title opens at its first line. The message is the product, so
// each refusal is rendered from a page a case wrote and held to the page name and
// the edit it asks for.
//
// Nothing here opens a socket: every case reads a file, or a string it wrote.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TESTDATA = path.join(ROOT, 'testdata')

// Every page under testdata/, in a subdirectory too, so a record filed one level
// down is covered rather than skipped. A page is markdown: the wire cases beside
// them are a fixture a test reads, not a record of a run.
const PAGES = fs.readdirSync(TESTDATA, { recursive: true })
  .filter(name => name.endsWith('.md'))
  .sort()

const readPage = page => fs.readFileSync(path.join(TESTDATA, page), 'utf8')

// The header: the blockquote the page opens with, taken as the run of quote lines
// that starts at the first line of prose. A page that buries its header under a
// summary has no header here, which is what "opens with" means. A page with no
// title has no line to start after, so its first line is where the prose starts.
function header (text) {
  const lines = text.split('\n')
  const title = lines.findIndex(line => /^#\s/.test(line))
  const banner = []
  for (const line of lines.slice(title + 1)) {
    if (line.trim() === '') continue
    if (!line.trimStart().startsWith('>')) break
    banner.push(line)
  }
  return banner.join('\n')
}

// The header as one line, so a claim may wrap. A sentence that says the page is a
// record reads the same wrapped or not.
const oneLine = text => header(text).replace(/^\s*>\s?/gm, '').replace(/\s+/g, ' ').trim()

// The three things the header says. The date is the page's own: the guard checks
// that one is written, never which one.
const RECORD = /Record, not documentation/
const TAKEN = /Taken \d{4}-\d{2}-\d{2}/
const BY = /Taken .+ by \S*[A-Za-z]/

const PREFIX = '> **Record, not documentation.** Taken 2026-11-07 by `mise run online`.'

// One claim, its pattern, and the sentence a page that lost it is refused with. The
// sentence is built here and nowhere else: it names the page and the edit, which is
// what an author acts on, and the case below renders it rather than restating it.
const CLAIMS = {
  record: {
    pattern: RECORD,
    refusal: page => 'testdata/' + page + ' does not say it is a record. Open the page with a header like:\n' + PREFIX
  },
  taken: {
    pattern: TAKEN,
    refusal: page => 'testdata/' + page + ' names no date for the run it records. Write the date the run was taken, ' +
      'as YYYY-MM-DD, in the header:\n' + PREFIX
  },
  by: {
    pattern: BY,
    refusal: page => 'testdata/' + page + ' names no command, rung, or witness that took the run. Say what took it ' +
      'in the header:\n' + PREFIX
  }
}

// One page held to one claim. The gate's three cases call this, and so do the cases
// that hand it a document of their own, so a page that fails is refused with the one
// sentence whether it came from testdata/ or from a string.
function holds (page, head, claim) {
  assert.match(head, claim.pattern, claim.refusal(page))
}

// One page and its header, so a case states its claim without repeating the read.
const heads = () => PAGES.map(page => ({ page, head: oneLine(readPage(page)) }))

test('testdata/ still holds the pages this guard reads', () => {
  // A directory that moved would leave every case below reading an empty list and
  // passing. A page deleted, or renamed out of markdown, is not this case's claim:
  // a list of names here would have to be edited to add a page, which is the drift
  // the scan avoids.
  assert.ok(PAGES.length > 0, 'testdata/ holds no page: the guard reads ' + PAGES.length + ' pages')
})

test('every page under testdata/ names itself a record', () => {
  for (const { page, head } of heads()) holds(page, head, CLAIMS.record)
})

test('every record says when it was taken', () => {
  for (const { page, head } of heads()) holds(page, head, CLAIMS.taken)
})

test('every record says what took it', () => {
  for (const { page, head } of heads()) holds(page, head, CLAIMS.by)
})

// The documents the cases below hand the reader. A string, not a file: testdata/ is the
// tree this guard reads, and a case that wrote a page there to read it back would be
// editing the evidence it guards.
const TITLED = '# A run\n\n> **Record, not documentation.** Taken 2026-11-07 by `mise run online`.\n\nWhat it says.\n'
const SUMMARY_FIRST = '# A run\n\nA summary of the run, in the author\'s own words.\n\n' +
  '> **Record, not documentation.** Taken 2026-11-07 by `mise run online`.\n'
const UNTITLED = '> **Record, not documentation.** Taken 2026-11-07 by `mise run online`.\n\n' +
  '> The second paragraph of the same header.\n'
const PLAIN = '# A run\n\nNo header here, and no claim to be a record.\n'

test('the header reader answers the blockquote a page opens with, and nothing a summary buried', () => {
  assert.equal(oneLine(TITLED), '**Record, not documentation.** Taken 2026-11-07 by `mise run online`.',
    'the blockquote the page opens with is the header, with the marker a blockquote is written with dropped')
  assert.equal(header(TITLED), '> **Record, not documentation.** Taken 2026-11-07 by `mise run online`.',
    'and header answers it as the page wrote it, quote marker and all')
  assert.equal(header(SUMMARY_FIRST), '',
    'a header under a summary is not one the page opens with, so the page answers no header at all')
  assert.equal(oneLine(SUMMARY_FIRST), '', 'and oneLine answers the empty string a headline check reads as "no header"')
  assert.equal(header(PLAIN), '', 'a page that opens with prose has no header')
  assert.equal(oneLine(UNTITLED),
    '**Record, not documentation.** Taken 2026-11-07 by `mise run online`. The second paragraph of the same header.',
    'a page with no title opens at its first line, and every quote line before a non-quote line is the same header')
})

test('a page that lost a claim is refused with the sentence that names the page and the edit', () => {
  // The message is the product: an author who reads it should not have to open this file to learn
  // what to write. The page name is one a case chose, and testdata/ is not edited by any case here.
  const page = 'a-page-the-case-wrote.md'
  for (const [key, claim] of Object.entries(CLAIMS)) {
    const sentence = claim.refusal(page)
    assert.match(sentence, new RegExp('testdata/' + page.replace(/\./g, '\\.')), key + ' names the page to open')
    assert.match(sentence, /header/, key + ' names the edit as one to the header')
    assert.match(sentence, /Record, not documentation/, key + ' shows the header to write')
    assert.throws(() => holds(page, oneLine(PLAIN), claim),
      error => error.message.includes(sentence), key + ' is the sentence the gate prints for a page that lost it')
  }
})
