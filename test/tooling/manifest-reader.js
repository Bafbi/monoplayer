// The manifest lines a guard reads, in the shapes this repository's files write them.
//
// There is no YAML library in this repo and no new dependency, so a guard reads the shapes these
// files use. Each reader says what it does with a line it cannot place. `rules` throws, because a
// guard that skips what it cannot parse passes on the one manifest that matters. `section` and
// `commentRuns` answer an empty result, so a caller asserts it read something. One copy, because
// two readers with two policies would disagree about the same manifest, which is the shape of bug
// these guards exist to prevent. mise.toml globs `*.test.js`, so this module is never run as a
// test.
//
// Nothing here counts its callers. A list in this header is a sentence that goes stale, and the
// files that import this module are the list.

// The one line policy both guards share: a blank line is nothing, and a comment is not
// data. It is one line's answer, so it cannot see a block scalar: four spaces of indent then a
// hash is a comment to this function and a value to the manifest when a `key: |` stands above it.
// A caller that has the document asks `withoutComments` or `commentRuns` instead (`#1002`).
export const isData = line => line.trim() !== '' && !line.trimStart().startsWith('#')

// The lines of a document that stand inside a block scalar's body, one boolean per line.
//
// A key and its `|` or `>` open a body, and the lines after it indented deeper than that key are
// the value. That is the rule `section` ends a body on, read forward, so no YAML reader is needed
// to tell the two apart. Chomping changes nothing here, and a comment on the opener's own line is
// part of the opener. An indentation indicator is not read at all: the walk takes the body's indent
// from its first content line, which is the same number for a document that writes the indicator
// correctly, so a mismatch between the two means a document YAML rejects, not one this walk reads
// wrong. A body is opaque, so the walk
// jumps past it: a line in it that looks like another key is still the value's text.
function scalarBodies (lines) {
  const body = new Array(lines.length).fill(false)
  for (let at = 0; at < lines.length; at += 1) {
    if (lines[at].trimStart().startsWith('#')) continue
    const opener = /^(\s*)\S+:\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?(?:\s+#.*)?\s*$/.exec(lines[at])
    if (opener === null) continue
    const keyIndent = opener[1].length
    let indent = null
    let index = at + 1
    for (; index < lines.length; index += 1) {
      if (lines[index].trim() === '') continue
      const lead = lines[index].length - lines[index].trimStart().length
      if (indent === null) {
        if (lead <= keyIndent) break
        indent = lead
      }
      if (lead < indent) break
      body[index] = true
    }
    at = index - 1
  }
  return body
}

// A document with its comments gone. A Service that says in prose "there is no tunnel here
// and there must never be one" is not a Service that publishes one, and a guard that cannot
// tell the two apart would make the comment the load-bearing part. A block scalar's body line
// stays whatever it starts with, because that line is the value.
export const withoutComments = text => {
  const lines = text.split('\n')
  const body = scalarBodies(lines)
  return lines.filter((line, at) => body[at] || !line.trimStart().startsWith('#')).join('\n')
}

// The comment runs of a document, in source order, each one as one text and with the source line
// each of its characters is on. `section` reads the lines under a key. This reads the prose, because
// a manifest restates a fact about a value in the comment beside it, and `isData` and
// `withoutComments` both drop those lines on purpose.
//
// The rules a caller needs to predict what comes back:
//
// - A run is the longest span of comment and blank lines that starts at a comment line. A data line
//   ends it, so a comment on the other side of that line is another run's.
// - A blank line does not end a run, and a `#` at any indent continues it. A block a manifest splits
//   into paragraphs is one run, because a reader takes it for one block and a fact in any of its
//   paragraphs is the same fact.
// - A block scalar's body is the value's, so no line in it starts a run and none continues one.
//   `scalarBodies` says why, and `deploy/driver/velocity.yaml` is the manifest that made the
//   difference visible: reading its TOML comments as this document's prose made the reader disagree
//   with the file about what the file says (`#1002`).
// - Lines are joined with the newline they stood on, and the `#` marker is stripped. A word split
//   across two lines would read as two words. No manifest here splits one. A bare `#` line is a line
//   of the run like any other, so it keeps its newline: `#\n# a` answers the text "\na", two lines
//   for the two the run covers (#1003). A line that holds no text contributes that newline and
//   nothing else, so `first` names the first line the run covers even when no character is marked
//   with it: the newline is marked with the line that follows, as the newline between any two lines
//   is. A run of one bare `#` has no text at all, and answers an empty `text` and an empty `lineOf`.
//
// The run is one text because a sentence wraps. The comment #723 emptied wrote "Mojang issues one
// version:" and "4." on consecutive lines, and a reader that tests one line at a time is green on
// it. A pattern that should not reach across two sentences therefore has to say so itself, by
// keeping its adjacency class off \n.
//
// Every run, and no marker. A reader that names a line reads nothing on the day a manifest moves its
// prose (#928). The live seed writes one block for both of its keys above the document. So the run
// above the key that block is about is empty, and a reader pointed at that key reads nothing or
// throws. A sweep makes the claim a guard can keep: this document's prose states no version
// anywhere.
//
// One run is `{ text, lineOf, first, last }`: the run as one text, the source line of every
// character, and the first and last line it covers. Those two name the block in a failure, which is
// what a caller needs to say where the sentence is.
//
// This is not surface-pointers.test.js's rule for the same bytes. That guard ends a run at a
// `#`-only line, because a pointer's claim is the paragraph it is written in. This one keeps the
// block, because the claim is the value's and the block is what a reader reads for the value.
//
// What it does not handle: a quoted value that wraps onto the next line, and a `#` line inside
// such a value, are read one line at a time. Telling those apart needs a YAML reader this repo does
// not have. This header states no fact about which shapes the tree writes: a sentence like that is
// how `#1002` started, and `block-scalar-bodies.test.js` sweeps `deploy/` for the answer.
//
// A trailing comment is left in place too. `replicas: 1 # one pod` is data to every export here,
// because none of them reads past a line's first character. `rules` refuses such a line rather than
// guess at where the value ends.
//
// A document with no comment answers [], which a caller cannot tell from prose that moved. So a
// guard that sweeps a document asserts it found a run.
export function commentRuns (text) {
  const lines = text.split('\n')
  const body = scalarBodies(lines)
  const runs = []
  let at = 0
  while (at < lines.length) {
    if (body[at] || !lines[at].trimStart().startsWith('#')) { at += 1; continue }
    const start = at
    while (at + 1 < lines.length &&
      (lines[at + 1].trim() === '' || (!body[at + 1] && lines[at + 1].trimStart().startsWith('#')))) at += 1
    const run = []
    for (let index = start; index <= at; index += 1) {
      if (lines[index].trim() !== '') run.push(index + 1)
    }
    // Joined on the line's position in the run, never on the text being empty: an empty first line
    // leaves `joined` empty too, and joining on that dropped the newline it stood on (#1003).
    const lineOf = []
    let joined = ''
    run.forEach((line, at) => {
      const body = lines[line - 1].replace(/^\s*#\s?/, '')
      if (at > 0) { joined += '\n'; lineOf.push(line) }
      joined += body
      lineOf.push(...new Array(body.length).fill(line))
    })
    runs.push({ text: joined, lineOf, first: run[0], last: run[run.length - 1] })
    at += 1
  }
  return runs
}

// The lines under a key, up to the next line indented no deeper than the key.
export function section (text, indent, key) {
  const lines = text.split('\n')
  const start = lines.findIndex(line => line === ' '.repeat(indent) + key + ':')
  if (start === -1) return ''
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') { body.push(line); continue }
    if (line.length - line.trimStart().length <= indent) break
    body.push(line)
  }
  return body.join('\n')
}

const RULE_KEYS = ['apiGroups', 'resources', 'resourceNames', 'verbs']

// The rules of a Role. A key this reader does not know, or a line it cannot place,
// throws: the guard has to read every rule it is asked to judge.
export function rules (text) {
  const body = text.split(/^rules:\s*$/m)[1]
  if (body === undefined) return []
  const parsed = []
  let current = null
  for (const line of body.split('\n')) {
    if (!isData(line)) continue
    if (line.length - line.trimStart().length < 2) break
    const opening = line.match(/^ {2}- (\S.*)$/)
    if (opening) {
      current = {}
      parsed.push(current)
      entry(current, opening[1])
      continue
    }
    const value = line.match(/^ {4}(\S.*)$/)
    if (!value || current === null) {
      throw new Error('this guard cannot read the rule line: ' + JSON.stringify(line))
    }
    entry(current, value[1])
  }
  return parsed
}

function entry (rule, text) {
  const found = text.match(/^([A-Za-z]+):\s*(\[.*\]|\S+)$/)
  if (!found) throw new Error('this guard cannot read the rule value: ' + JSON.stringify(text))
  const [, key, value] = found
  if (!RULE_KEYS.includes(key)) throw new Error('this guard does not know the rule key ' + key)
  if (key in rule) throw new Error('the rule sets ' + key + ' twice')
  rule[key] = value.startsWith('[')
    ? [...value.matchAll(/"([^"]*)"/g)].map(match => match[1])
    : [value]
  if (value.startsWith('[') && !value.endsWith(']')) {
    throw new Error('this guard reads flow-style lists only: ' + key + ' ' + value)
  }
}
