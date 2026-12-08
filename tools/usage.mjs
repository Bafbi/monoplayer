#!/usr/bin/env node
// What agents actually ran, counted: per tool, per `mise run` task, and per page.
//
//   node tools/usage.mjs [dir ...] [--root <dir>]
//
// These are the three counts a trim decision turns on. "Nobody reads that page",
// "that task is unused", "that tool is dead weight" were arguments until a
// hand-run over ~/.pi/agent/sessions answered them with numbers, and two of those
// numbers overturned a proposal to delete two pages agents read dozens of times
// (#1077).
//
// A tool call is the subject, and its arguments are all that is counted. A
// message record carries parts: thinking text, tool calls, tool results. Only a
// part whose type is toolCall is read, so a pasted AGENTS.md, which names every
// tool, every task and several pages, counts nothing. A count over text reports
// every tool as used; the hand-run did that first and had to be redone.
//
// The harness wraps every call in one dispatch tool, `codemode`, and records the
// calls the script made inside the call's result, as `message.nestedCalls.calls`.
// So a row is the tool that ran, not the wrapper: when a dispatch call's result
// records its nested calls, those calls are the rows and the dispatch is not.
// Read the other way the tools table is almost all `codemode`, which measures
// the harness and answers nothing about which tool to trim (#1077 council, C).
// A dispatch call whose result recorded no nested call is still a row, so a call
// that failed before it ran stays visible.
//
// The unit is one mention inside the arguments of a counted call, not one call.
// A command that names a task twice counts twice, because the second mention is
// work a reader might trim. A call is one row of the tools table.
//
// This is a report, not a gate. A number that fails a build teaches every agent
// to optimise the number, and the number is here to inform a human's decision
// about a file, not to be a target.
//
// A page path is resolved against --root (the working directory by default) by
// its longest suffix that names a file there, so one page reached by an absolute
// path, by "./x" and by "x" is one row. A path that resolves to nothing keeps the
// name it was given: a page an agent named that the tree no longer holds is a
// finding, not a parse failure.
//
// With no directory argument it reads the sessions this repository recorded: every
// session directory under ~/.pi/agent/sessions whose session recorded a working
// directory naming this repository. The name comes from the git common directory,
// so a worktree of the checkout is this repository and a clone of something else
// is not.
//
// It reads a line at a time and skips a line that is not JSON, because a session
// file is not the journal: the journal's own writer never tears a record, so
// src/observability/journal.js's readNdjson throws on one. A session comes from a
// harness that a full disk, a kill, or a suspended machine can interrupt mid-line,
// and one real session holds exactly that record: a torn line, a newline, then the
// next record. Failing there would lose every record after it, so the count of
// them is reported instead.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

// Every option takes a value, so one list is what the parser accepts and what the
// usage block must name. test/tooling/usage-report.test.js holds the two equal in
// both directions: a line naming a flag nothing reads teaches a command that
// fails, and a flag with no line is one a reader never learns.
export const OPTIONS = ['root']

export const USAGE = `usage: node tools/usage.mjs [dir ...] [--root <dir>]

  dir          a session directory, or one session file. Repeat it to read
               several. Default: every session this repository recorded under
               ~/.pi/agent/sessions, worktrees of this checkout included.

  --root <dir> the tree a page path is resolved against, so one page reached by
               an absolute and a relative path is one row. Default: the working
               directory.

Counts one per mention inside the arguments of a counted call, and never a
mention in message text: a pasted AGENTS.md names every tool. It is a report, not
a gate, and the last three lines name what it cannot see.
`

class UsageError extends Error {}

function usage (message) {
  throw new UsageError(message)
}

// The task name a `mise run` mention names. The name grammar is
// test/tooling/pages-mise-tasks.test.js's: a letter or a digit, then letters,
// digits, "_", ":", and "-". A second grammar here would capture a prefix of a
// name and call it a task (#875). Two shapes that pattern does not allow are
// added deliberately: mise's own flags between the words, because AGENTS.md
// tells an agent to put them before the task ("mise run --force //x:lint"), and
// a colon after the name, which is punctuation, as in "`mise run gate:up`: it
// wakes the rows". #1109 asks where this grammar should live.
const TASK = /\bmise run((?:\s+-{1,2}[\w-]+)*)\s+([a-z0-9][a-z0-9:_-]*)/g

// A page token, as test/tooling/surface-pointers.test.js spells one, except that a
// token may start at a slash so an absolute path is read whole: a page outside the
// tree keeps the path it was named by, leading slash and all.
const PAGE = /[\w/][\w./-]*\.md\b/g

// Every string a call's arguments hold, at any depth. A call passes an object: a
// command, a path, a pattern, or a script with all three inside it.
function strings (value, into = []) {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) for (const item of value) strings(item, into)
  else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) strings(item, into)
  return into
}

// The longest suffix of a named path that is a file under the root, so one page
// is one row however it was spelled. A token nothing resolves keeps its name.
function pageNamed (token, root, resolved) {
  const seen = resolved.get(token)
  if (seen !== undefined) return seen
  const segments = token.replace(/^\.\//, '').split('/').filter(Boolean)
  let named = (token.startsWith('/') ? '/' : '') + segments.join('/')
  for (let index = 0; index < segments.length; index++) {
    const candidate = segments.slice(index).join('/')
    if (fs.existsSync(path.join(root, candidate))) {
      named = candidate
      break
    }
  }
  resolved.set(token, named)
  return named
}

function bump (map, key) {
  map.set(key, (map.get(key) ?? 0) + 1)
}

// One counted call: its row in the tools table, and the mentions its arguments
// hold. A call whose name the model misspelled counts as the name it wrote, which
// is what the harness recorded and what the report can honestly say.
function countCall (name, args, counts) {
  bump(counts.tools, name ?? '(unnamed)')
  for (const text of strings(args)) {
    for (const match of text.matchAll(TASK)) {
      // A name made only of digits is a flag's value, as in
      // "mise run --window 60 lanes", not a task anyone can run.
      if (/^\d+$/.test(match[2])) continue
      bump(counts.tasks, match[2].replace(/:$/, ''))
    }
    for (const match of text.matchAll(PAGE)) bump(counts.pages, pageNamed(match[0], counts.root, counts.resolved))
  }
}

// A file's first line, read without loading the file: a session's header is its
// first record, and a session file is up to tens of megabytes.
function firstLine (file) {
  const handle = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(4096)
    const read = fs.readSync(handle, buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, read).toString('utf8')
    const end = text.indexOf('\n')
    return end === -1 ? text : text.slice(0, end)
  } finally {
    fs.closeSync(handle)
  }
}

// The repository's own name, read from the git common directory so a worktree
// answers with the checkout it belongs to. Outside a repository, the directory's
// own name is the best answer there is.
function repositoryName (root) {
  const common = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd: root, encoding: 'utf8' })
  if (common.status === 0 && common.stdout.trim() !== '') {
    return path.basename(path.dirname(common.stdout.trim()))
  }
  return path.basename(root)
}

// One session file. A dispatch call is resolved against the result that recorded
// its nested calls, so the file is read once and the calls it proposed are held
// until the file ends. That is a few thousand small objects for a long session.
async function countFile (file, counts) {
  const proposed = new Map()
  const replaced = new Set()
  const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })
  for await (const line of lines) {
    if (line.trim() === '') continue
    let record
    try {
      record = JSON.parse(line)
    } catch {
      counts.torn++
      continue
    }
    const message = record?.message
    if (message === undefined || message === null) continue

    const nested = message.nestedCalls?.calls
    if (Array.isArray(nested) && nested.length > 0) {
      replaced.add(message.toolCallId)
      for (const inner of nested) countCall(inner?.name, inner?.arguments, counts)
      continue
    }

    const content = message.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part?.type !== 'toolCall') continue
      proposed.set(part.id ?? proposed.size, { name: part.name, arguments: part.arguments })
    }
  }
  for (const [id, part] of proposed) if (!replaced.has(id)) countCall(part.name, part.arguments, counts)
  counts.files++
}

// The session files one argument names: a directory holds session files, and a
// file is itself.
function filesAt (where) {
  if (!fs.existsSync(where)) return null
  const stat = fs.statSync(where)
  if (stat.isFile()) return [where]
  if (!stat.isDirectory()) return null
  const sessionFiles = fs.readdirSync(where).filter(name => name.endsWith('.jsonl')).sort()
    .map(name => path.join(where, name))
  // A directory that exists and holds no session is the same answer as one that
  // does not: the reader asked for a session and there is none to read.
  return sessionFiles.length === 0 ? null : sessionFiles
}

// Every session file this repository recorded, for a run with no argument. A
// session names its own working directory; when the header is unreadable, the
// directory's own slug names it, which is how the harness derives it from the cwd.
function recordedSessions (root) {
  const settings = path.join(os.homedir(), '.pi', 'agent', 'sessions')
  if (!fs.existsSync(settings)) {
    throw new Error(settings + ' holds no session: run an agent with the pi harness first')
  }
  const name = repositoryName(root)
  const keeps = file => {
    const header = firstLine(file)
    try {
      const cwd = JSON.parse(header).cwd
      if (typeof cwd === 'string') return cwd.split(path.sep).includes(name)
    } catch {}
    // The harness names a session directory after the cwd it recorded, so a
    // header this reader cannot parse still leaves the slug to read.
    return path.basename(path.dirname(file)).split('-').includes(name)
  }
  let held = 0
  const files = []
  for (const entry of fs.readdirSync(settings, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    for (const file of filesAt(path.join(settings, entry.name)) ?? []) {
      held++
      if (keeps(file)) files.push(file)
    }
  }
  return { settings, files, held }
}

// One table, the count first and right-aligned, so a long name cannot push the
// numbers out of a column and a reader scans the counts down one edge.
function table (heading, map) {
  const rows = [...map].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
  const lines = ['', heading]
  for (const [name, count] of rows) lines.push('  ' + String(count).padStart(7) + '  ' + name)
  return lines.join('\n')
}

function scope (scanned, files, held, torn) {
  const plural = (count, one, many) => count + ' ' + (count === 1 ? one : many)
  const where = scanned.length === 1 ? ' in ' + scanned[0] : ' in ' + scanned.length + ' directories'
  // With no argument the directory holds every repository's sessions, so the line
  // says how many of them were read. A reader who sees only the smaller number
  // cannot tell a narrow scan from a quiet machine.
  const read = held === null ? plural(files, 'session file', 'session files')
    : files + ' of ' + plural(held, 'session file', 'session files')
  const skipped = torn === 0 ? '' : ', ' + plural(torn, 'record was not JSON and was skipped', 'records were not JSON and were skipped')
  return read + where + skipped
}

async function main (argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const scanned = []
    let root = process.cwd()
    for (let index = 0; index < argv.length; index++) {
      const argument = argv[index]
      if (argument === '--root') {
        const value = argv[++index]
        if (value === undefined) usage('--root needs a directory')
        root = path.resolve(value)
        continue
      }
      if (argument.startsWith('-')) usage('unknown option: ' + argument)
      scanned.push(path.resolve(argument))
    }

    const counts = {
      tools: new Map(), tasks: new Map(), pages: new Map(),
      resolved: new Map(), root, torn: 0, files: 0
    }
    let files = []
    let held = null
    let read = scanned
    if (scanned.length === 0) {
      const recorded = recordedSessions(root)
      files = recorded.files
      held = recorded.held
      read = [recorded.settings]
      if (files.length === 0) {
        // The command line was right and the machine holds no session for this
        // repository, which is an environment answer, not a usage error.
        io.stderr.write('usage: ' + recorded.settings + ' holds ' + recorded.held +
          ' session file(s) and none was recorded from this repository (' + repositoryName(root) + ')\n' +
          'usage: name the directory to read one\n')
        return 1
      }
    } else {
      for (const place of scanned) {
        const found = filesAt(place)
        if (found === null) {
          // A path that is not there is an environment failure, not a usage
          // error: the command line was right and the path was not made.
          io.stderr.write('usage: ' + place + ' holds no session file\n')
          return 1
        }
        files.push(...found)
      }
    }

    for (const file of files) await countFile(file, counts)

    const calls = [...counts.tools.values()].reduce((sum, count) => sum + count, 0)
    // The first line is the report speaking, so it is not `usage:`: that prefix
    // belongs to the tool's own name, the way `journal:` and `protocol:` do, and
    // one word naming two things is one reading with two answers.
    io.stdout.write('counted: ' + scope(read, counts.files, held, counts.torn) + ', ' + calls + ' tool calls\n')
    io.stdout.write(table('tools', counts.tools) + '\n')
    io.stdout.write(table('mise run tasks', counts.tasks) + '\n')
    io.stdout.write(table('pages', counts.pages) + '\n')
    io.stdout.write('\n' +
      'counting: one per mention inside the arguments of a counted call, and never inside message\n' +
      'text, so a pasted AGENTS.md counts nothing. A dispatch call whose result recorded its\n' +
      'nested calls is replaced by them, so a row is the tool that ran.\n' +
      'not visible: a call inside a batch its tool cut short, a call that never ran and left no\n' +
      'result, a fork that repeats its parent session\'s calls, and the human\'s own runs. A T3\n' +
      'thread is counted, because a child agent writes a session file like any other, and no file\n' +
      'says which thread or sub-agent a call came from. A machine with no session here is out.\n')
    return 0
  } catch (error) {
    io.stderr.write('usage: ' + String(error?.message ?? error) + '\n')
    if (error instanceof UsageError) io.stderr.write(USAGE)
    return error instanceof UsageError ? 2 : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A reader that closes the pipe first (head, grep -m1) is not an error.
  process.stdout.on('error', (error) => {
    if (error.code === 'EPIPE') process.exit(0)
    throw error
  })
  process.exitCode = await main()
}
