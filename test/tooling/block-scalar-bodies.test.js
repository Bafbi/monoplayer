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
// The scan below is the oracle, and it is deliberately not the reader's own walk. A guard that asked
// the reader where the bodies are would be green on a reader that reads every body as prose, which
// is the bug this file exists for. So one rule lives here in eight lines, and the two disagreeing
// fails the build instead of quietly editing a manifest.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { commentRuns, withoutComments } from './manifest-reader.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DEPLOY = path.join(ROOT, 'deploy')

// `key: |` or `key: >`, with the chomping and indentation indicators YAML allows after the
// indicator, and nothing after it. A comment line is never an opener.
const OPENER = /^(\s*)\S+:\s+[|>](?:[+-][1-9]?|[1-9][+-]?)?\s*$/

// One boolean per line: is this line inside a block scalar's body? The body starts at the first
// non-blank line deeper than the key, and runs to the first non-blank line no deeper than that. A
// blank line inside it holds no text, so it is left out rather than marked.
function bodyLines (lines) {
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

test('no manifest hands a block scalar body to a guard as prose', () => {
  assert.ok(manifests.length > 0, 'deploy/ holds a manifest, and this guard sweeps them')
  let bodyCount = 0

  for (const file of manifests) {
    const name = path.relative(ROOT, file).split(path.sep).join('/')
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    const body = bodyLines(lines)
    const bodyLinesOf = body.flatMap((inside, at) => (inside ? [at + 1] : []))
    bodyCount += bodyLinesOf.length

    // No run of the manifest's prose may name a body line. `lineOf` is the source line of every
    // character, so the check is the run the unread guard would have swept, not the run's first line.
    for (const run of commentRuns(text)) {
      for (const line of new Set(run.lineOf)) {
        if (!body[line - 1]) continue
        assert.fail(name + ':' + line + ' is a block scalar body line, and the reader served it as ' +
          'the prose of the run at lines ' + run.first + '-' + run.last + ': ' +
          JSON.stringify(run.text))
      }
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

    // The guard says nothing about a manifest that writes no block scalar, so the sweep asserts it
    // read at least one elsewhere: a run that finds none is a scan that stopped working.
    if (bodyLinesOf.length > 0 && name.endsWith('velocity.yaml')) {
      assert.ok(bodyLinesOf.includes(30),
        'deploy/driver/velocity.yaml:30 is the body line #1002 was filed for, and this scan finds it')
    }
  }

  assert.ok(bodyCount > 0,
    'a manifest under deploy/ writes a block scalar body, and this guard reads at least one: ' +
    'a tree with none is a scan to re-point, not a tree to pass')
})
