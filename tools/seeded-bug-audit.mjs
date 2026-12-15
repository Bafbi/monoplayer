#!/usr/bin/env node
// A manual seeded-bug audit. It plants one named mutation at a time in a temporary
// copy of the tree, runs the test that should catch it, and reports killed,
// survived or invalid. The tool never edits the working tree and never joins the
// gate.
//
//   node tools/seeded-bug-audit.mjs
//
// Each mutation names the bug class it represents and the test expected to catch
// it. "killed" means that test failed after the mutation was applied.
// "survived" means it still passed. "invalid" means the audit could not draw a
// verdict: the baseline test failed, the tool could not apply the mutation, the
// named test did not run, or the test command timed out. Exit is 0 when every
// mutation is killed, 1 when one survives, and 2 when one is invalid.
//
// The suite already simulates some mutations from the test side. This audit proves
// a source line is load-bearing. Remove it, and the named case fails.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// The service classes the audit covers. Each find text is deliberately
// small and textually unique. A source edit then fails the preflight instead of
// silently planting nothing.
export const MUTATIONS = [
  {
    id: 'cache-shared-across-bodies',
    bugClass: 'cache ownership',
    expectedTest: 'test/core/body-caches.test.js',
    expectedTestName: '#260 two bodies do not share state, sequence numbers, or a snapshot',
    file: 'src/core/body-caches.js',
    find: '    const existing = caches.get(body)',
    replace: '    const existing = [...caches.values()][0]'
  },
  {
    id: 'refused-replay-counted-as-delivered',
    bugClass: 'delivery reporting',
    expectedTest: 'test/service/replay-refused.test.js',
    expectedTestName: '#717 a cached replay frame the leg refused is counted as refused, and not as replayed',
    file: 'src/service/monoplayer.js',
    find: '    metrics.framesReplayed += replayed',
    replace: '    metrics.framesReplayed += replayed + refused'
  },
  {
    id: 'closed-channel-stays-registered',
    bugClass: 'lifecycle disposal',
    expectedTest: 'test/core/channels.test.js',
    expectedTestName: '#269 a channel ends with its connection, and the body keeps whatever is left',
    file: 'src/core/channels.js',
    find: '    byId.delete(id)\n    const onBody = channelsOn(record.body)\n    onBody.delete(id)',
    replace: '    const onBody = channelsOn(record.body)\n    // seeded mutation: the closed channel stays in both maps'
  }
]

const DEFAULT_INCLUDE = ['src', 'test/support', 'package.json']

function copyWorkspace ({ root, destination, testFile }) {
  if (typeof destination !== 'string' || destination.length === 0) {
    throw new Error('copyWorkspace needs a destination directory')
  }
  fs.mkdirSync(destination, { recursive: true })
  for (const item of [...DEFAULT_INCLUDE, testFile]) {
    const source = path.join(root, item)
    if (!fs.existsSync(source)) continue
    fs.cpSync(source, path.join(destination, item), { recursive: true })
  }
  const modules = path.join(root, 'node_modules')
  if (fs.existsSync(modules)) {
    fs.symlinkSync(modules, path.join(destination, 'node_modules'), 'dir')
  }
  return destination
}

// Apply one mutation inside the temporary workspace, never the repo root. A target
// outside the workspace, a missing marker, or an ambiguous marker is an invalid
// mutation. The tool does not guess around any of them.
export function applyMutation (mutation, workspace) {
  const boundary = fs.realpathSync(workspace)
  const repo = fs.realpathSync(ROOT)
  if (boundary === repo || repo.startsWith(boundary + path.sep) || boundary.startsWith(repo + path.sep)) {
    throw new Error('refusing to mutate the working tree: ' + boundary)
  }
  const requested = path.resolve(boundary, mutation.file)
  if (requested !== boundary && !requested.startsWith(boundary + path.sep)) {
    throw new Error('mutation file is outside the workspace: ' + mutation.file)
  }
  let target
  try {
    target = fs.realpathSync(requested)
  } catch (error) {
    throw new Error('mutation file not found: ' + mutation.file + ' (' + String(error?.message ?? error) + ')')
  }
  if (target !== boundary && !target.startsWith(boundary + path.sep)) {
    throw new Error('mutation file resolves outside the workspace: ' + mutation.file)
  }
  if (typeof mutation.find !== 'string' || mutation.find.length === 0) {
    throw new Error('mutation marker is empty: ' + mutation.id)
  }
  let source
  try {
    source = fs.readFileSync(target, 'utf8')
  } catch (error) {
    throw new Error('mutation file not found: ' + mutation.file + ' (' + String(error?.message ?? error) + ')')
  }
  const occurrences = source.split(mutation.find).length - 1
  if (occurrences === 0) throw new Error('mutation marker not found in ' + mutation.file + ': ' + mutation.id)
  if (occurrences > 1) {
    throw new Error('mutation marker matched ' + occurrences + ' times, and must match once in ' + mutation.file + ': ' + mutation.id)
  }
  const mutated = source.replace(mutation.find, () => mutation.replace)
  fs.writeFileSync(target, mutated)
}

function escapeRegExp (text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Minimal TAP reader matching test/tooling/bug-replay-corpus.test.js. It keeps the
// outcome and kind of each reported case. A skipped or absent test is never read
// as a pass.
function tapResults (stdout) {
  const lines = String(stdout ?? '').split('\n')
  const results = []
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(/^\s*(ok|not ok)\s+\d+\s+-\s+(.*)$/)
    if (!match) continue
    let description = match[2]
    let outcome = match[1] === 'ok' ? 'pass' : 'fail'
    const directive = description.match(/\s+#\s+(SKIP|TODO)\b.*$/)
    if (directive) {
      outcome = directive[1] === 'SKIP' ? 'skip' : 'todo'
      description = description.slice(0, directive.index)
    }
    let kind = null
    let inDetails = false
    for (let next = index + 1; next < lines.length; next++) {
      const trimmed = lines[next].trim()
      if (!inDetails) {
        if (trimmed === '---') inDetails = true
        else break
        continue
      }
      if (trimmed === '...') break
      const type = trimmed.match(/^type:\s*'?(suite|test)'?$/)
      if (type) {
        kind = type[1]
        break
      }
    }
    results.push({ title: description.replace(/\\(.)/g, '$1'), outcome, kind })
  }
  return results
}

function namedOutcome (result, testName) {
  const matches = tapResults(result.stdout).filter(item => item.title === testName)
  const cases = matches.filter(item => item.kind === 'test')
  if (cases.length === 0) return 'absent'
  if (cases.some(item => item.outcome === 'skip' || item.outcome === 'todo')) return 'skipped'
  if (cases.every(item => item.outcome === 'pass')) return 'pass'
  return 'fail'
}

function resultOf (mutation, status, detail) {
  return {
    id: mutation.id,
    bugClass: mutation.bugClass,
    expectedTest: mutation.expectedTest,
    expectedTestName: mutation.expectedTestName,
    status,
    detail
  }
}

function runExpectedTest (mutation, workspace, timeoutMs) {
  // A test run inside a test worker inherits these two variables, and a nested
  // `node --test` that sees them refuses to run any file. Drop them so the same
  // audit works both from a shell and from its unit test.
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.NODE_TEST_WORKER_ID
  const pattern = '^' + escapeRegExp(mutation.expectedTestName) + '$'
  return spawnSync(process.execPath, [
    '--test',
    '--test-reporter=tap',
    '--test-name-pattern=' + pattern,
    mutation.expectedTest
  ], {
    cwd: workspace,
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    maxBuffer: 16 * 1024 * 1024
  })
}

function detailOf (result) {
  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') return 'timed out'
    return String(result.error.message ?? result.error)
  }
  const text = String(result.stderr ?? '').trim()
  if (text.length === 0) return 'exit ' + result.status
  const lastLine = text.split('\n').filter(Boolean).at(-1) ?? text
  return 'exit ' + result.status + ': ' + lastLine.slice(0, 240)
}

function auditMutation (mutation, { root = ROOT, timeoutMs = 120_000 } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'monoplayer-seeded-bug-audit-'))
  try {
    copyWorkspace({ root, destination: workspace, testFile: mutation.expectedTest })
    const baseline = runExpectedTest(mutation, workspace, timeoutMs)
    const baselineOutcome = baseline.error ? 'error' : namedOutcome(baseline, mutation.expectedTestName)
    if (baseline.error || baseline.status !== 0 || baselineOutcome !== 'pass') {
      return resultOf(mutation, 'invalid', 'baseline expected test did not pass before mutation: ' + baselineOutcome + ' (' + detailOf(baseline) + ')')
    }
    try {
      applyMutation(mutation, workspace)
    } catch (error) {
      return resultOf(mutation, 'invalid', String(error?.message ?? error))
    }
    const outcome = runExpectedTest(mutation, workspace, timeoutMs)
    if (outcome.error) {
      return resultOf(mutation, 'invalid', 'test command failed after mutation: ' + detailOf(outcome))
    }
    const mutatedOutcome = namedOutcome(outcome, mutation.expectedTestName)
    if (mutatedOutcome === 'absent' || mutatedOutcome === 'skipped') {
      return resultOf(mutation, 'invalid', 'expected test did not run after mutation: ' + mutatedOutcome)
    }
    if (mutatedOutcome === 'pass') {
      return resultOf(mutation, 'survived', 'expected test passed with the mutation applied')
    }
    return resultOf(mutation, 'killed', 'expected test failed with the mutation applied: ' + detailOf(outcome))
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
}

export function audit ({ root = ROOT, mutations = MUTATIONS, timeoutMs = 120_000 } = {}) {
  const results = mutations.map(mutation => auditMutation(mutation, { root, timeoutMs }))
  return { root, results }
}

export function formatReport (report) {
  const lines = ['seeded-bug audit: ' + report.root]
  for (const result of report.results) {
    lines.push(
      result.status.padEnd(8) + ' ' +
      result.id + ' [' + result.bugClass + '] expected ' +
      result.expectedTest + ': ' + result.expectedTestName +
      ' (' + result.detail + ')'
    )
  }
  const count = status => report.results.filter(result => result.status === status).length
  lines.push(
    report.results.length + ' mutations: ' +
    count('killed') + ' killed, ' +
    count('survived') + ' survived, ' +
    count('invalid') + ' invalid'
  )
  return lines.join('\n') + '\n'
}

function main () {
  const report = audit()
  process.stdout.write(formatReport(report))
  if (report.results.some(result => result.status === 'invalid')) return 2
  if (report.results.some(result => result.status === 'survived')) return 1
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
