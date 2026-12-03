// Every block scalar under deploy/ is a value to test/tooling/manifest-reader.js (#1002). A
// manifest writes one as `key: |`, and the lines indented deeper than that key are the value: a
// ConfigMap's TOML, a Paper server's YAML, a JSON body. Their own comment lines are content, so a
// guard that reads the document's prose must not read them, and a guard that drops comment lines
// must not drop them.
//
// deploy/driver/velocity.yaml is the one that was wrong: its body carries TOML comments, and the
// reader served them as the manifest's comment until #1002. Nothing swept that file, so nothing
// noticed.
//
// The scan below is a second opinion, and it does not import the reader's walk. A guard that asked
// the reader where the bodies are would be green on a reader that reads every body as prose, which
// is the bug this file exists for. It reads fewer openers than the reader on purpose: the reader
// also opens a body whose indicator carries an indentation digit, and one whose line ends in a
// comment, and `manifest-reader.test.js` carries both. A rule that grew in both places at once
// would stop being a second opinion.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { commentRuns, withoutComments } from './manifest-reader.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEPLOY = path.join(ROOT, 'deploy')

// A key and its `|` or `>`, a chomping indicator allowed, and nothing after it. A comment line is
// never an opener.
const OPENER = /^(\s*)\S+:\s+[|>][+-]?\s*$/

// One boolean per line: is this line inside a block scalar's body? The body starts at the first
// non-blank line deeper than the key and runs to the first non-blank line no deeper than that. A
// blank line inside it holds no text, so it is left out rather than marked.
function insideScalar (lines) {
  const body = new Array(lines.length).fill(false)
  for (let at = 0; at < lines.length; at += 1) {
    const opener = lines[at].trimStart().startsWith('#') ? null : OPENER.exec(lines[at])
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

const manifests = fs.readdirSync(DEPLOY, { recursive: true })
  .filter(entry => entry.endsWith('.yaml') || entry.endsWith('.yml'))
  .map(entry => path.join(DEPLOY, entry))
  .sort()

const relative = file => path.relative(ROOT, file).split(path.sep).join('/')

test('no manifest hands a block scalar body to a guard as prose', () => {
  assert.ok(manifests.length > 0, 'deploy/ holds a manifest, and this guard sweeps them')
  let read = 0

  for (const file of manifests) {
    const name = relative(file)
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    const body = insideScalar(lines)
    read += body.filter(Boolean).length

    // No run of the manifest's prose may name a body line. `lineOf` is the source line of every
    // character, so this checks the run an unread guard would have swept, not the run's first line.
    for (const run of commentRuns(text)) {
      const taken = [...new Set(run.lineOf)].filter(line => body[line - 1])
      if (taken.length === 0) continue
      assert.fail(name + ':' + taken.join(',') + ' falls in a block scalar body, and the reader ' +
        'served it as the prose of the run at lines ' + run.first + '-' + run.last + ': ' +
        JSON.stringify(run.text))
    }

    // And no body line may be deleted, because a line dropped from the document is a value the
    // guards after this one no longer read. `kept` is the document with its comment lines gone, in
    // order, so a body line that survives still stands at the cursor.
    const kept = withoutComments(text).split('\n')
    let cursor = 0
    for (let at = 0; at < lines.length; at += 1) {
      if (body[at]) {
        assert.equal(kept[cursor], lines[at],
          name + ':' + (at + 1) + ' is a block scalar body line, and withoutComments deleted it')
      }
      if (kept[cursor] === lines[at]) cursor += 1
    }
    assert.equal(cursor, kept.length, name + ' reads back as a subsequence of its own lines')
  }

  assert.ok(read > 0,
    'a manifest under deploy/ writes a block scalar body, and this guard reads at least one: a tree with none is a scan to re-point, not a tree to pass')
})

// The file #1002 was filed for, read here as well as above. The key is found by its own text rather
// than by a line number, because a line inserted above it would move the number and leave this case
// green about a line it no longer means.
test('the scan finds the block scalar body that #1002 was filed for', () => {
  const file = path.join(DEPLOY, 'driver', 'velocity.yaml')
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  const key = lines.findIndex(line => line.trim() === 'velocity.toml: |')
  assert.ok(key >= 0, 'deploy/driver/velocity.yaml writes `velocity.toml: |`, and this guard reads it')

  const under = lines.slice(key + 1)
  const comment = key + 1 + under.findIndex(line => line.trimStart().startsWith('#'))
  assert.ok(under.some(line => line.trimStart().startsWith('#')),
    'the body under `velocity.toml: |` carries a TOML comment, which is the line #1002 was filed for')
  assert.ok(insideScalar(lines)[comment],
    'deploy/driver/velocity.yaml:' + (comment + 1) + ' is a TOML comment inside the body, and this scan reads it as one')
})
