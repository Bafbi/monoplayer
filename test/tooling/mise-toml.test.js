// The cases for test/tooling/mise-toml.js (#1000). Every guard that reads mise.toml reads it through
// this module, and every one of them handed it the file the repo ships: its policy was asserted
// through whatever that one document happens to write. A reader whose edge cases are today's mise.toml has
// the edge cases mise.toml has, so a shape it does not write is a rule nobody tests, and an edit to
// the walk is green until the shipped file changes shape.
//
// So every case below hands the reader a document written for it. The shapes mise.toml does not
// write are the ones a rewrite would break: a list wrapped over two lines, a table that runs to the
// end of the file, a table inside a task, and a multi-line `run` carrying an escape. Two rows pin a
// limit the module's header names rather than fixing it, and say so where they stand.
//
// Each case registers the export it reads, and the last case holds what ran to the module's own
// export list, so a fifth export fails here instead of shipping uncased, and a case that stopped
// running fails too (#885, #961). The registrar is this file's own copy, as the two case files beside
// it each have theirs: it is six lines, and one home for the shared test helpers is #862's business.
//
// The one case that reads the tree is the one over `MISE_TOML`: the constant's whole job is to name
// the repo's file, and a document written for the case cannot say where the repo's file is.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as mise from './mise-toml.js'
import { tempRoot } from '../support/temp.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// Each export, beside the title of the case below that reads it. A list of names here would be a
// count of the exports, and a count is green with the wrong four: the coverage case at the end
// compares this table's names to the module's own.
const CASE = {
  MISE_TOML: 'MISE_TOML names the mise.toml at the repo root, which is the file every caller means',
  readList: 'readList answers the values on one line, and nothing for a key the block does not write',
  readMiseTable: 'readMiseTable answers one table body, and a header or a body line decides where it ends',
  readMiseTasks: 'readMiseTasks reads one entry per task table, with the run mise hands the task'
}

// The exports whose case has run, in run order. node:test runs the cases at one level in the order
// they are declared, so the case at the end of this file reads every name the ones above it
// registered. A registration rather than a scan of this file's text, because a scan proves a case is
// mentioned and never that it runs (#710).
const RAN = []

const cased = (name, body) => {
  assert.ok(CASE[name] !== undefined, 'the case table names ' + name)
  test(CASE[name], () => { RAN.push(name); body() })
}

// A document written for the case, at a path both readers that take one can be handed. It is never
// the repo's mise.toml: a case that wrote the shipped file would be editing what the guards read.
const written = (name, text) => {
  const file = path.join(tempRoot('mise-toml-'), name)
  fs.writeFileSync(file, text)
  return file
}

cased('MISE_TOML', () => {
  assert.equal(path.resolve(fileURLToPath(mise.MISE_TOML)), path.join(ROOT, 'mise.toml'),
    'MISE_TOML is the mise.toml at the repo root, and a moved module that kept the relative URL would fail here. ' +
    'This is the one case that reads the tree, because a document written for the case cannot say where the repo\'s file is')
  assert.ok(mise.readMiseTasks().size > 0,
    'and readMiseTasks reads that file when no path is named, which is what every caller in the tree relies on')
})

cased('readList', () => {
  const body = 'depends = ["install", "check"]\nwait_for = ["test"]'
  assert.deepEqual(mise.readList(body, 'depends'), ['install', 'check'],
    'a key answers its values in the order it writes them')
  assert.deepEqual(mise.readList(body, 'wait_for'), ['test'],
    'and each key answers its own line, not the one above it')
  assert.deepEqual(mise.readList(body, 'needs'), [],
    'a key the block does not write answers no list, which a caller asserts rather than reads as one value')
  // Pinned, not fixed: the module's header says single-line keys, and a list wrapped over two lines
  // answers nothing. mise.toml writes none, so no caller has had to notice, and the row is here so
  // the limit is a decision the day one is written by hand.
  assert.deepEqual(mise.readList('depends = [\n  "a", "b"\n]', 'depends'), [],
    'a list wrapped over two lines is not a shape this reader places, and the header says so')
  assert.deepEqual(mise.readList("depends = ['a']", 'depends'), [],
    'and a literal-string list answers nothing, because the walk reads double quotes')
})

cased('readMiseTable', () => {
  const file = written('mise.toml', [
    '[deps.pnpm]',
    'version = "11"',
    '',
    '[settings]',
    'experimental = true',
    '',
    '[tasks.a]',
    'run = "x"'
  ].join('\n'))

  assert.equal(mise.readMiseTable('deps.pnpm', file), 'version = "11"\n',
    'a table answers its own lines, and the header below it ends them')
  assert.equal(mise.readMiseTable('settings', file), 'experimental = true\n',
    'a blank line inside a table does not end it')
  assert.equal(mise.readMiseTable('nope', file), '',
    'a table the document does not write answers the empty string a caller asserts rather than assumes')

  // A table at the end of the file has no header after it to end it, which the separated-body walk
  // below would get wrong by reading the rest as nothing.
  const tail = written('tail.toml', '[settings]\na = 1\nb = 2')
  assert.equal(mise.readMiseTable('settings', tail), 'a = 1\nb = 2',
    'a table that runs to the end of the file answers to the end of the file')

  // The exception `ENDS_BLOCK` exists for: a shell line that opens with a bracket and a space is a
  // body line, and mise.toml writes one inside a task's run. No table carries one today, which is
  // why the shape is written here.
  const shell = written('shell.toml', '[settings]\n[ "$#" -eq 0 ] || exit 2\na = 1')
  assert.equal(mise.readMiseTable('settings', shell), '[ "$#" -eq 0 ] || exit 2\na = 1',
    'a line that opens with a bracket and a space is a body line, not the next table')
})

cased('readMiseTasks', () => {
  const file = written('tasks.toml', [
    '[tasks.install]',
    'description = "Install the dependencies."',
    'depends = ["deps:install"]',
    'run = "pnpm install"',
    '',
    '[tasks."dev:up"]',
    "run = '''",
    '#!/usr/bin/env bash',
    '[ "$#" -eq 0 ] || exit 2',
    '[[ -f mise.toml ]] || exit 3',
    "'''",
    '',
    '[tasks.multi]',
    'run = """',
    'echo "a\\tb"',
    '"""',
    '',
    '[tasks.silent]',
    'run = ""',
    '',
    '[tasks.empty]',
    'description = "Nothing to run."'
  ].join('\n'))

  const tasks = mise.readMiseTasks(file)
  assert.deepEqual([...tasks.keys()], ['install', 'dev:up', 'multi', 'silent', 'empty'],
    'a bare header and a quoted one name the same map, in source order, so a colon in a name is not a table')
  assert.equal(tasks.get('install').description, 'Install the dependencies.',
    'a description answers its own line')
  assert.deepEqual(tasks.get('install').depends, ['deps:install'], 'and depends answers its list')
  assert.deepEqual(tasks.get('install').wait_for, [],
    'a key the block does not write answers no list')
  assert.equal(tasks.get('dev:up').run,
    '#!/usr/bin/env bash\n[ "$#" -eq 0 ] || exit 2\n[[ -f mise.toml ]] || exit 3\n',
    'a literal multi-line run answers its body, and neither a shell test nor a double-bracket test opens a block')
  assert.equal(tasks.get('multi').run, 'echo "a\tb"\n',
    'a basic multi-line run answers its body with the escapes a TOML basic string takes undone')
  assert.equal(tasks.get('silent').run, '', 'an empty run answers the empty string')
  assert.equal(tasks.get('empty').run, '',
    'and a task that writes no run at all answers the same one, which a caller reads as no command')

  // A table inside a task is mise's `[tasks.build.env]`, and no mise.toml here writes one. It ends
  // the task above it and opens no task of its own: a reader that named it would report a task called
  // `build.env`, which no operator wrote, and a guard that walked every task would assert a
  // description for a table of environment variables.
  const nested = written('nested.toml', [
    '[tasks.build]',
    'run = "gradle build"',
    '[tasks.build.env]',
    'JAVA_HOME = "/opt/java"'
  ].join('\n'))
  const nestedTasks = mise.readMiseTasks(nested)
  assert.deepEqual([...nestedTasks.keys()], ['build'],
    'a table inside a task ends the task it follows and opens none of its own')
  assert.equal(nestedTasks.get('build').run, 'gradle build',
    'so the task it follows keeps its own lines and nothing else')

  // A quoted name is the one way mise writes a dot in a task name, and TOML reads it as a name
  // rather than a table.
  const dotted = written('dotted.toml', ['[tasks."build.env"]', 'run = "x"'].join('\n'))
  assert.deepEqual([...mise.readMiseTasks(dotted).keys()], ['build.env'],
    'a quoted name with a dot is a task, because a bare one is a table inside a task')
})

// Last, so it reads every case above it. A fifth export fails here until it has a case, and a case
// that is deleted, commented out, or never collected is a name that never arrived (#885, #961).
test('every export of the reader has a case, and that case ran', () => {
  assert.deepEqual(Object.keys(CASE).sort(), Object.keys(mise).sort(),
    'the case table names one case per export of the reader, so a fifth export cannot land uncased')
  assert.deepEqual(RAN.slice().sort(), Object.keys(mise).sort(),
    'and every one of those cases ran: a case deleted or commented out leaves its export uncased')
})
