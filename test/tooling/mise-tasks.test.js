// The gate's shape, pinned because a pull request that edits mise.toml also
// edits the gate it is judged by (#28).
//
// The ticket promises three things about mise.toml: check still runs every cheap
// rung, each verify:<area> task composes rungs instead of copying them, and a
// failing rung names the next one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { loadLadder } from '../../src/ladder/next-rung.js'
import { tempRoot } from '../support/temp.js'
import { readMiseTasks } from './mise-toml.js'

const AREAS = ['relay', 'custody', 'driver', 'deploy']
const tasks = readMiseTasks()

test('the unit rung runs every test directory except the spike', () => {
  const unit = tasks.get('test')
  const dirs = fs.readdirSync(new URL('../', import.meta.url), { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)

  // The spike opens real sockets, so it stays out of the unit rung and runs as
  // its own rung. Every other directory must be listed, or a new test directory
  // would silently never run: one per src directory, plus support/ for the rig
  // the fake-integration tests share.
  const brace = unit.body.match(/test\/\{([^}]+)\}/)
  assert.ok(brace, 'the unit rung lists its test directories in one brace glob')
  const listed = brace[1].split(',').map(name => name.trim())

  assert.ok(dirs.includes('spike'), 'test/spike holds the socket spike')
  for (const dir of dirs.filter(name => name !== 'spike')) {
    assert.ok(listed.includes(dir), `the unit rung runs test/${dir}/`)
  }
  assert.ok(!listed.includes('spike'), 'the unit rung keeps the socket spike out')

  // package.json runs the same list for anyone who types npm test. A second
  // copy can drift, so the gate reads both.
  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(
    [...pkg.scripts.test.matchAll(/test\/(\{([^}]+)\})/g)].map(m => m[2]),
    [brace[1].trim()],
    'npm test runs the same brace list as mise run test'
  )
})

test('the lint rung syntax-checks src, test, and tools in one process', () => {
  const lint = tasks.get('lint')

  assert.match(lint.body, /node .*tools\/check-syntax\.mjs/, 'lint runs the syntax checker')
  assert.doesNotMatch(lint.body, /xargs -0 -n1 node --check/, 'no process per file')
  assert.doesNotMatch(lint.body, /node --check/, 'syntax parsing is one Node process')
})

// #215. The gate used to be a bare `depends`, and mise sends SIGTERM to every
// still-running sibling the moment one rung fails. A killed rung then printed the
// reason it was killed as if it were its own failure, which is how a unit file
// that holds no promise came to report one. So the gate owns no dependency edge:
// it runs the list below through `mise run --continue-on-error`, and mise names
// each rung that failed.
test('the gate runs every rung to its end and names the ones that failed', () => {
  const check = tasks.get('check')
  const rungs = tasks.get('check:rungs')

  assert.ok(check, 'mise.toml defines check')
  // A dependency edge is the thing mise cancels. The gate must own the run.
  assert.deepEqual(check.depends, [], 'check has no sibling for a failure to cancel (#215)')
  assert.match(
    check.run,
    /exec mise run --continue-on-error --skip-tools check:rungs/,
    'check runs its rungs with --continue-on-error, so no rung is killed'
  )
  assert.match(check.run, /\[ "\$#" -eq 0 \]/, 'check refuses an argument it cannot forward')

  assert.ok(rungs, 'mise.toml defines the list of rungs check runs')
  // Which three, mise.toml owns: the ladder page's bottom rungs, held together by
  // test/tooling/pages-mise-tasks.test.js. A second copy of the list here would
  // be a second home, and the one that drifts.
  assert.doesNotMatch(rungs.body, /^\s*run\s*=/m, 'the list composes rungs instead of running a command')
  assert.match(rungs.description, /mise run check/, 'the list says the gate is how to run it')
})

// The gate stays one command, because that is what AGENTS.md tells an agent to
// run before it reports a change done. The ticket that split attribution from
// cancellation (#215) keeps that promise, so the promise is checked here.
test('AGENTS.md names the gate as one command, and says what a red one reports', () => {
  const agents = fs.readFileSync(new URL('../../AGENTS.md', import.meta.url), 'utf8')
  const bullet = agents.split('\n').find(line => line.includes('**The gate**'))

  assert.ok(bullet, 'AGENTS.md carries the gate bullet')
  assert.match(bullet, /`mise run check`/, 'the done criterion is one command')
  assert.match(bullet, /names the rungs that failed/, 'and a red gate names the rungs that failed')
})

test('every verify:<area> task composes tasks instead of copying a command', () => {
  for (const area of AREAS) {
    const task = tasks.get(`verify:${area}`)

    assert.ok(task, `mise.toml defines verify:${area}`)
    assert.doesNotMatch(task.body, /^\s*run\s*=/m, `verify:${area} has no run of its own`)
    assert.ok(task.depends.length > 1, `verify:${area} composes more than one task`)
    assert.ok(task.depends.includes('check'), `verify:${area} runs the gate first`)
    for (const dependency of task.depends) {
      assert.ok(tasks.has(dependency), `verify:${area} depends on a real task: ${dependency}`)
    }
  }
})

test('an expensive rung waits for the gate instead of racing it', () => {
  const expensive = new Map([
    ['verify:relay', 'spike'],
    ['verify:custody', 'online'],
    ['verify:driver', 'driver:scenario'],
    ['verify:deploy', 'image:build:no-push']
  ])

  // mise runs sibling depends concurrently, so the area task cannot order them.
  for (const [area, rung] of expensive) {
    assert.ok(tasks.get(area).depends.includes(rung), `${area} composes ${rung}`)
    assert.ok(tasks.get(rung).wait_for.includes('check'), `${rung} waits for check`)
  }
  assert.ok(
    tasks.get('driver:scenario').wait_for.includes('driver:build'),
    'driver:scenario waits for the driver build'
  )
})

test('verify:deploy builds the image without publishing it', () => {
  // The push is not part of what a Dockerfile change needs proven, and the
  // registry the script pushes to is one the manifests do not reference (#33).
  const noPush = tasks.get('image:build:no-push')
  const publish = tasks.get('image:build')
  const deploy = tasks.get('verify:deploy')

  assert.ok(noPush, 'mise.toml defines image:build:no-push')
  assert.match(noPush.body, /run = "PUSH=0 scripts\/build-image\.sh"/, 'the no-push task sets PUSH=0')
  assert.ok(noPush.wait_for.includes('check'), 'image:build:no-push waits for the gate')

  assert.match(publish.body, /run = "scripts\/build-image\.sh"/, 'the debug publish path is unchanged')
  assert.doesNotMatch(publish.body, /PUSH=0/, 'the publish path never sets PUSH=0')

  assert.ok(deploy.depends.includes('image:build:no-push'), 'verify:deploy composes the no-push build')
  assert.equal(deploy.depends.includes('image:build'), false, 'verify:deploy never publishes')
  assert.doesNotMatch(deploy.body, /publishes to the/, 'the description stops warning about a publish')
})

test('the secrets link stays out of the gate and off the network', () => {
  const link = tasks.get('secrets:link')

  assert.ok(link, 'mise.toml defines secrets:link')
  assert.match(link.body, /run = "scripts\/link-secrets\.sh"/, 'secrets:link runs the script')
  // CI checks out without secrets. A gate that linked them would either fail or,
  // worse, pass a rung that only works on one machine.
  assert.equal(link.depends.length, 0, 'secrets:link depends on nothing')
  for (const [name, task] of tasks) {
    assert.equal(
      (task.depends ?? []).includes('secrets:link'),
      false,
      `${name} must not depend on secrets:link`
    )
  }
})

// A task description is the promise a reader acts on (#123). Two of them
// overpromised: one said the testbed run always restores the live deployment,
// and one installed the driver into the pair the 26.2 client cannot join.
test('testbed:run names the restore it performs and the recovery it leaves to an operator', () => {
  const run = tasks.get('testbed:run')
  const down = tasks.get('testbed:down')

  assert.ok(run, 'mise.toml defines testbed:run')
  // The three halves the description has to carry: what the run restores, the
  // case the promise does not cover, and the command that recovers it. The old
  // text, "always restoring the live deployment", matched none of them.
  assert.match(run.description, /restores the live deployment/, 'the promise names what it restores')
  assert.match(run.description, /interrupt/, 'and the case the promise does not cover')
  assert.match(run.description, /mise run testbed:down/, 'with the command that recovers an interrupted run')
  assert.match(down.description, /restore the live deployment/, 'the recovery the run names is a real task')
})

// The driver install path is tools/driver/README.md, not a task (#123). The task
// that used to sit here ran install.sh with no environment, so it cloned the
// 26.1.2 record pair (docs/driver-lane.md): gate-b-player and
// gate-b-player-fabric, the client the 26.2 jar refuses to load. Retargeting it
// did not save it. gate-b-player-262-fabric already exists on the display host,
// install.sh exits 1 when the instance exists, and that host has no checkout for
// mise to run in, so no form of the task worked where the Prism root lives.
// Nothing referenced it, so it is gone. install.sh takes the pair from BASE and
// INSTANCE with no default (#190), so a task that installs the driver again
// names the 26.2 pair itself.
test('the driver install path is a script, not a mise task', () => {
  assert.equal(
    tasks.has('driver:install'),
    false,
    'tools/driver/README.md carries the install, and only it'
  )
  // A task that runs the installer with a jar, not the lint rung that
  // syntax-checks the script.
  for (const [name, task] of tasks) {
    if (!/tools\/driver\/install\.sh [^ ]*\.jar/.test(task.body)) continue
    assert.match(task.body, /BASE=gate-b-player-262(?![-\w])/, name + ' names the 26.2 base instance')
    assert.match(task.body, /INSTANCE=gate-b-player-262-fabric(?![-\w])/, name + ' names the 26.2 driver instance')
  }
})

test('every rung task names the next rung when it fails', () => {
  for (const rung of loadLadder()) {
    for (const name of rung.tasks) {
      const task = tasks.get(name)

      assert.ok(task, `mise.toml defines the rung task ${name}`)
      assert.ok(
        task.body.includes(`node src/ladder/next-rung.js ${name} $?`),
        `mise run ${name} prints the next rung on failure, with the exit status`
      )
    }
  }
})
// #540: the resolve stage is the whole point of the lint rung's second half, and a
// stage with no guard is one a later cleanup deletes while the description still
// claims it runs. The rule is read from the config the stage uses.
test('the lint rung resolves every identifier its files read, not only their syntax (#540)', () => {
  const lint = tasks.get('lint')

  assert.match(lint.body, /pnpm exec eslint/, 'lint runs the resolve stage')
  assert.match(lint.description, /resolve every identifier/, 'and the description says so, so deleting the stage is a visible edit')

  const config = fs.readFileSync(new URL('../../eslint.config.js', import.meta.url), 'utf8')
  assert.match(config, /'no-undef': 'error'/, 'no-undef is the rule that catches a read of a name no scope declares')
})

// #1057: `no-undef` catches a read of a name no scope declares and says nothing
// about a declaration nothing reads, so the rule that does was off and the class
// was invisible. This pins the rule on, and it reads the config the lint stage
// loads rather than its text: a comment naming a rule, or an options object the
// block never passes, satisfies a search and not the gate.
test('the lint rung fails on a declaration nothing reads, with the options the config sets (#1057)', async () => {
  const blocks = (await import('../../eslint.config.js')).default

  const covering = blocks.find(block => block.files?.includes('src/**/*.js'))
  assert.ok(covering, 'a block of eslint.config.js covers src/')
  const rule = covering.rules?.['no-unused-vars']
  assert.ok(Array.isArray(rule), 'and that block turns no-unused-vars on, with an options object')
  assert.equal(rule[0], 'error', 'a warning would leave the gate green with a dead declaration in the tree')
  assert.deepEqual(rule[1], { vars: 'all', args: 'none', caughtErrors: 'all', ignoreRestSiblings: true },
    'the options are this tree\'s: a parameter and a rest sibling are deliberate shape, a catch binding nothing reads is the outlier')

  for (const block of blocks) {
    const setting = block.rules?.['no-unused-vars']
    const severity = Array.isArray(setting) ? setting[0] : setting
    assert.notEqual(severity, 'off',
      'the rule is never switched off: a file that needs an exception names the binding, so the rest of the file keeps being read')
  }

  assert.match(tasks.get('lint').description, /declaration nothing reads/,
    'and the rung description says so, so deleting the rule is a visible edit')
})

// #846. `pnpm exec eslint` with no file list parses every `.js` and `.mjs` under
// #846. `pnpm exec eslint` with no file list parses every `.js` and `.mjs` under
// the working directory, gitignored or not. A throwaway script under `.scratch/`
// is the placement AGENTS.md asks for, so one of those failed the gate for every
// worktree of the clone. The stage is handed the files git owns instead.
// The fixture is a temp repo, never a scratch file in this one: a test that
// litters the working directory is the defect it is testing.
test('the lint rung resolves the files git owns, not every file under the working directory (#846)', () => {
  const resolveStage = tasks
    .get('lint')
    .body
    .match(/git ls-files[^|\n]*\|\s*xargs -0[^\n]*pnpm exec eslint[^\n]*/)
  assert.ok(resolveStage, 'the resolve stage is handed a file list, because a bare pnpm exec eslint walks the working directory')

  // A command's NUL-separated output, as a list. Both lists below come from one.
  const nulList = (command, cwd) => spawnSync('bash', ['-c', command], { cwd })
    .stdout.toString()
    .split('\0')
    .filter(Boolean)

  const dir = tempRoot('monoplayer-lint-scope-')
  const write = (name, body) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    fs.writeFileSync(path.join(dir, name), body)
  }
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' })

  git('init', '--quiet')
  write('.gitignore', '.scratch/\n')
  write('src/tracked.js', 'export const tracked = 1\n')
  write('test/added-later.js', 'export const later = 1\n')
  write('.scratch/throwaway.js', 'function a() {\n  if (x) {\n')
  git('add', '.gitignore', 'src/tracked.js')

  const [listCommand] = resolveStage[0].match(/git ls-files[^|\n]*/)
  const listed = nulList(listCommand, dir)

  assert.ok(listed.includes('src/tracked.js'), 'a tracked source file is resolved')
  assert.ok(listed.includes('test/added-later.js'), 'a new source file is resolved before anyone commits it')
  assert.deepEqual(
    listed.filter(name => name.startsWith('.scratch/')),
    [],
    'a throwaway script under .scratch/ is not resolved, so it cannot fail the gate'
  )

  // The flags the stage needs, each load-bearing. Measured:
  // `printf '' | xargs printf 'ran\n'` prints `ran` and exits 0, so `-r` is what
  // stops an empty list from becoming the bare walk this change removes.
  // `eslint gone.js` exits 2 with "No files matching the pattern", and `--cached`
  // still lists a file deleted in the working tree before the deletion is staged.
  assert.match(resolveStage[0], /xargs -0 -r\b/, 'an empty list runs nothing instead of every file under the working directory')
  assert.match(resolveStage[0], /--no-error-on-unmatched-pattern/, 'a file deleted but still indexed does not fail the run')
  assert.match(resolveStage[0], /--no-warn-ignored/, 'a file git owns that the config ignores does not warn on every run')
  const eslintArguments = resolveStage[0].match(/pnpm exec eslint([^)]*)/)[1].split(/\s+/).filter(Boolean)
  assert.deepEqual(
    eslintArguments.filter(argument => !argument.startsWith('--')),
    [],
    'eslint is handed the list and nothing else, so a path argument cannot add the working directory back'
  )

  // The change swaps a whole-tree walk for a list, so its own risk is a list
  // narrower than the walk it replaced. Every tracked file under the three
  // directories the parse stage walks has to be on it.
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const resolved = nulList(listCommand, root)
  const walked = nulList('git ls-files -z -- src test tools', root).filter(name => /\.m?js$/.test(name))

  assert.deepEqual(
    walked.filter(name => !resolved.includes(name)),
    [],
    'every tracked file the parse stage reads is on the resolve stage list'
  )
})