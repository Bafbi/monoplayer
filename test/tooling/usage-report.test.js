// \`mise run usage\` counts what agents actually ran (#1077).
//
// Every claim about a tool, a task or a page being used was an argument until a
// hand-run over \`~/.pi/agent/sessions\` answered three of them with a count, and
// two of those counts overturned a proposal to delete two pages nobody thought was
// read. So the count is a tool, and this file holds it.
//
// Two rules are the subject. First, only a tool call counts: message text never
// does, because a pasted \`AGENTS.md\` names every tool and a count over text
// reports every tool as used. The fixture's text records carry that pasted list,
// and a count that reads them fails here. Second, the row is the tool that ran, not
// the dispatch tool that wrapped it: this harness records the calls a
// \`codemode\` script made inside the call's result, and those are the rows
// (#1077 council, C). The fixture writes both shapes, and a count that adds the
// dispatch to its nested calls reports both.
//
// The fixture is shaped like the real thing and lives in a temp root, never in
// \`~/.pi\`: a session record carrying its cwd, then message records whose content
// is the parts Pi writes, a result record carrying \`nestedCalls\`, and one line
// that is not JSON at all, which a real session holds where a full disk cut a
// record in half. \`HOME\` points into the fixture for the case that reads the
// default, so no case reaches the operator's profile.
//
// It is a report, not a gate, so no case asserts a floor a real run must clear.
// The cases assert the arithmetic, the scope, and the two sentences a reader
// needs: what was counted, and what cannot be seen.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { tempRoot } from '../support/temp.js'
import { OPTIONS, USAGE } from '../../tools/usage.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const TOOL = path.join(ROOT, 'tools', 'usage.mjs')

// A session file as Pi writes it. One object per line; the last one may have no
// newline, because the harness appends as it goes.
const session = cwd => ({ type: 'session', version: 3, id: 'session-1', timestamp: 'T0', cwd })
const message = (role, content) => ({ type: 'message', id: 'm', parentId: null, timestamp: 'T1', message: { role, content } })
const call = (name, args, id = 'call-' + name) => ({ type: 'toolCall', id, name, arguments: args })

// A plain call the harness did not wrap: its own record, no result.
const plain = (name, args, id) => message('assistant', [call(name, args, id)])

// A dispatch call and the result that records what its script ran. The real
// shape, read from a session on this machine: the part is one record, the nested
// calls are on the toolResult record of the same call id.
const dispatch = (id, script, nested, { complete = true } = {}) => [
  message('assistant', [call('codemode', { code: script }, id)]),
  {
    type: 'message',
    id: 'r-' + id,
    parentId: id,
    timestamp: 'T2',
    message: {
      role: 'toolResult',
      toolCallId: id,
      toolName: 'codemode',
      content: [{ type: 'text', text: 'Script completed' }],
      isError: false,
      nestedCalls: {
        complete,
        calls: nested.map(([name, args], index) => ({
          id: id + '/' + (index + 1),
          name,
          status: 'ok',
          arguments: args
        }))
      }
    }
  }
]

const lines = records => records.map(record => JSON.stringify(record)).join('\n') + '\n'

// The pasted list, in the two places a text count would read it.
const PASTED = 'AGENTS.md: use codemode, read, grep; run mise run check and mise run gate:up; read docs/testing-ladder.md'
const paste = () => [
  message('assistant', [{ type: 'thinking', thinking: PASTED }]),
  message('user', [{ type: 'text', text: PASTED }])
]

// A repository, its session directories, and the fixture home they sit in.
function rig () {
  const dir = tempRoot('monoplayer-usage-')
  const repo = path.join(dir, 'monoplayer')
  const sessions = path.join(dir, 'home', '.pi', 'agent', 'sessions')
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'testdata'), { recursive: true })
  // The pages exist, so a path spelled one way resolves to the one row the others
  // do: the tree is what decides, not a guess about prefixes.
  fs.writeFileSync(path.join(repo, 'docs', 'testing-ladder.md'), '# the ladder\n')
  fs.writeFileSync(path.join(repo, 'testdata', 'skin-verdict.md'), '# the verdict\n')
  spawnSync('git', ['init', '--quiet'], { cwd: repo })

  const slug = where => '--' + where.split('/').join('-') + '--'
  const put = (where, name, records) => {
    const at = path.join(sessions, slug(where))
    fs.mkdirSync(at, { recursive: true })
    fs.writeFileSync(path.join(at, name), lines(records))
    return at
  }

  const run = (args, { home = path.join(dir, 'home') } = {}) => spawnSync(
    process.execPath,
    [TOOL, ...args],
    { encoding: 'utf8', cwd: repo, env: { ...process.env, HOME: home, LANG: 'C' } }
  )

  return { dir, repo, sessions, slug, put, run }
}

// The rows of one table in the report, as name/count pairs. The report is a table
// a human reads, so the reader is the stdout it prints: a heading line, then one
// indented row per name, and a blank line ending the table.
function table (stdout, heading) {
  const rows = []
  let inside = false
  for (const line of stdout.split('\n')) {
    if (line.trim() === heading) { inside = true; continue }
    if (!inside) continue
    if (line.trim() === '') break
    const row = line.match(/^\s*(\d+)\s+(\S.*?)\s*$/)
    assert.ok(row, 'a row of "' + heading + '" is a count and its name: ' + JSON.stringify(line))
    rows.push([row[2], Number(row[1])])
  }
  assert.ok(inside, 'the report prints a "' + heading + '" table: ' + stdout)
  return Object.fromEntries(rows)
}

test('a row is the tool that ran, not the dispatch that wrapped it', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...paste(),
    ...dispatch('call-dispatch', 'say hello', [
      ['read', { path: 'docs/testing-ladder.md' }],
      ['bash', { command: 'mise run check' }]
    ]),
    plain('bash', { command: 'mise run loopback' }, 'call-plain')
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'tools'), { bash: 2, read: 1 },
    'the dispatch is replaced by the calls its result recorded, and the plain bash call is its own row')
})

test('a dispatch that recorded no nested call is still a row', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    plain('codemode', { code: 'say hello' }, 'call-bare'),
    // A batch cut short still recorded the calls it ran; the dispatch is replaced.
    ...dispatch('call-cut', 'say hello', [['read', { path: 'docs/testing-ladder.md' }]], { complete: false })
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'tools'), { codemode: 1, read: 1 },
    'a call that ran nothing is visible as the dispatch, and a cut-short batch is replaced by the calls it kept')
})

test('a task is counted once per mention inside a counted call, and never in the dispatch script', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...paste(),
    // The script names a task the nested bash also runs. Counting the script text
    // as well would report gate:up and check twice, which is the double count the
    // nested-call rule exists to avoid.
    ...dispatch('call-a', 'run mise run gate:up and mise run check', [
      ['bash', { command: 'mise run check && mise run check:rungs' }],
      ['bash', { command: 'mise run check -- --verbose' }]
    ])
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'mise run tasks'), { check: 2, 'check:rungs': 1 },
    'one per mention in the nested commands: check twice, check:rungs once, and gate:up only in the script and the pasted text')
})

test('a mise flag before the task still names it, and a flag value names nothing', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    plain('bash', { command: 'mise run --force check' }, 'call-a'),
    plain('bash', { command: 'mise run --continue-on-error --skip-tools check:rungs' }, 'call-b'),
    plain('bash', { command: 'mise run --window 60' }, 'call-c')
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'mise run tasks'), { check: 1, 'check:rungs': 1 },
    'AGENTS.md tells an agent to put mise flags before the task name, and "60" is a flag value, not a task')
})

test('a page is counted however it is spelled, and one path is one row', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...paste(),
    ...dispatch('call-a', 'read the ladder', [
      ['read', { path: 'docs/testing-ladder.md' }],
      ['read', { path: './docs/testing-ladder.md' }],
      ['read', { path: path.join(h.repo, 'docs', 'testing-ladder.md') }],
      ['read', { path: 'testdata/skin-verdict.md' }],
      ['read', { path: '/opt/elsewhere/README.md' }]
    ])
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'pages'), {
    'docs/testing-ladder.md': 3,
    'testdata/skin-verdict.md': 1,
    '/opt/elsewhere/README.md': 1
  },
  'three spellings of one page are one row, because the tree resolves the path. A page the tree ' +
  'does not hold keeps the path it was named by, leading slash and all')
})

test('--root is the tree a page is resolved against', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...dispatch('call-a', 'read', [
      ['read', { path: path.join(h.repo, 'docs', 'testing-ladder.md') }],
      ['read', { path: 'testdata/skin-verdict.md' }]
    ])
  ])

  const elsewhere = path.join(h.dir, 'another-tree')
  fs.mkdirSync(path.join(elsewhere, 'testdata'), { recursive: true })
  fs.writeFileSync(path.join(elsewhere, 'testdata', 'skin-verdict.md'), '# read from here\n')

  const at = h.run([path.join(h.sessions, h.slug(h.repo)), '--root', elsewhere])
  assert.equal(at.status, 0, at.stderr)
  assert.deepEqual(table(at.stdout, 'pages'), { 'testdata/skin-verdict.md': 1, [path.join(h.repo, 'docs', 'testing-ladder.md')]: 1 },
    'the tree named by --root decides: one page it holds resolves, and one it does not keeps its whole path')
})

test('the report says what it counted and what it cannot see', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...paste(),
    ...dispatch('call-a', 'read', [['bash', { command: 'mise run check' }]])
  ])

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /one per mention/, 'the report says the counting unit, so a reader knows a task named twice counts twice')
  assert.match(out.stdout, /not visible/i, 'and it ends by naming what it could not see')
  assert.match(out.stdout, /sub-agent/, 'one of them is which thread or sub-agent a call belongs to')
  assert.match(out.stdout, /the human's own runs/, "and the human's own runs")
  assert.match(out.stdout, /1 session file/, 'it says how many files it read, so a reader can judge the scope')
})

test('a session file still being written is read, past its torn record', () => {
  const h = rig()
  h.put(h.repo, 'one.jsonl', [
    session(h.repo),
    ...dispatch('call-a', 'x', [['bash', { command: 'mise run check' }]])
  ])
  // A real session holds this: the machine filled its disk, so the harness wrote
  // part of a record, a newline, then carried on. One torn line, and a record
  // after it that must still count.
  fs.appendFileSync(path.join(h.sessions, h.slug(h.repo), 'one.jsonl'),
    '{"type":"message","id":"tor' + '\n' +
    JSON.stringify(plain('read', { path: 'docs/testing-ladder.md' }, 'call-b')) + '\n')

  const out = h.run([path.join(h.sessions, h.slug(h.repo))])
  assert.equal(out.status, 0, 'a torn record is not a failure: ' + out.stderr)
  assert.deepEqual(table(out.stdout, 'tools'), { read: 1, bash: 1 },
    'the record after the torn line counts, and the torn line itself does not')
  assert.match(out.stdout, /1 record was not JSON and was skipped/,
    'and the report says a record was skipped, so a reader is not told the file was whole')
})

test('a path that is not there exits 1 and names the path it looked for', () => {
  const h = rig()
  const missing = path.join(h.dir, 'no-such-sessions')

  const out = h.run([missing])
  assert.equal(out.status, 1, 'a missing path is an environment failure, not a usage error')
  assert.match(out.stderr, new RegExp('usage: ' + missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the message names the path a reader must fix: ' + out.stderr)
})

test('a machine with no session for this repository exits 1 and names the directory', () => {
  const h = rig()
  // Another repository's session is the only one recorded, so the default finds
  // nothing while the machine is not empty.
  h.put(path.join(h.dir, 'other-repo'), 'elsewhere.jsonl', [
    session(path.join(h.dir, 'other-repo')),
    plain('bash', { command: 'mise run check' }, 'call-a')
  ])

  const out = h.run([])
  assert.equal(out.status, 1, 'the command line was right and the machine holds no session for this repo: ' + out.stderr)
  assert.match(out.stderr, new RegExp(h.sessions.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the message names the directory a reader must look in: ' + out.stderr)
  assert.doesNotMatch(out.stderr, /usage: node tools\/usage\.mjs/,
    'and prints no usage block, because nothing about the command line was wrong')
})

test('an option nothing reads exits 2 with the usage block', () => {
  const h = rig()

  const out = h.run(['--nope'])
  assert.equal(out.status, 2, out.stderr)
  assert.match(out.stderr, /usage: node tools\/usage\.mjs/, 'the usage block is the answer to a typo')
})

test('the usage block names exactly the options the parser takes', () => {
  // Both directions, because a line naming a flag nothing reads teaches a command
  // that fails, and a flag with no line is one a reader never learns.
  const documented = [...USAGE.matchAll(/^\s+--([a-z-]+)/gm)].map(match => match[1])
  assert.deepEqual([...documented].sort(), [...OPTIONS].sort(),
    'the usage block and OPTIONS disagree: ' + documented.join(', ') + ' vs ' + OPTIONS.join(', '))
})

test('with no argument it reads the sessions this repository recorded, worktrees included', () => {
  const h = rig()
  // The main checkout, a worktree of it beside another repository's session.
  const worktree = path.join(h.dir, 'worktrees', 'monoplayer', 't3-abc123')
  h.put(h.repo, 'main.jsonl', [session(h.repo), plain('bash', { command: 'mise run check' }, 'call-a')])
  h.put(worktree, 'branch.jsonl', [session(worktree), plain('bash', { command: 'mise run loopback' }, 'call-b')])
  h.put(path.join(h.dir, 'other-repo'), 'elsewhere.jsonl', [session(path.join(h.dir, 'other-repo')), plain('bash', { command: 'mise run check' }, 'call-c')])

  const out = h.run([])
  assert.equal(out.status, 0, out.stderr)
  assert.deepEqual(table(out.stdout, 'mise run tasks'), { check: 1, loopback: 1 },
    'the checkout and its worktree are this repository; the other repository is not')
  assert.match(out.stdout, /2 of 3 session files in /,
    'and the line says how many of the machine\'s sessions it read, so a narrow scan cannot pass for a quiet machine')
})

test('a directory that holds no session exits 1 and names the directory', () => {
  const h = rig()
  const empty = path.join(h.dir, 'a-directory-with-no-session')
  fs.mkdirSync(empty)

  const out = h.run([empty])
  assert.equal(out.status, 1, 'a directory with no session is an environment answer, not an empty report')
  assert.match(out.stderr, new RegExp('usage: ' + empty.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    'the message names the directory a reader must look in: ' + out.stderr)
  assert.doesNotMatch(out.stderr, /usage: node tools\/usage\.mjs/,
    'and prints no usage block, because nothing about the command line was wrong')
})
