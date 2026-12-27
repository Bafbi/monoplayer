// The lint rung's parse stage: one Node process reads every .js, .mjs and .cjs
// file under src, test and tools, and fails on syntax errors in ESM and CJS.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tempRoot } from '../support/temp.js'

const TOOL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'check-syntax.mjs')
const runIn = (cwd, ...args) => spawnSync(process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--experimental-vm-modules',
  TOOL,
  ...args
], { encoding: 'utf8', cwd })
const write = (dir, name, body) => {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
  fs.writeFileSync(path.join(dir, name), body)
}

test('check-syntax accepts ESM, CJS, and a vendor script in one process', () => {
  const dir = tempRoot('monoplayer-syntax-ok-')
  write(dir, 'package.json', JSON.stringify({ type: 'module' }))
  write(dir, 'src/esm.js', 'export const one = 1\n')
  write(dir, 'test/esm.mjs', 'export const two = async () => await 2\n')
  write(dir, 'src/panel/public/vendor/htmx.min.js', '!function(){var a=1;/* minified */}()\n')
  write(dir, 'src/legacy/package.json', JSON.stringify({ type: 'commonjs' }))
  write(dir, 'src/legacy/script.js', 'const one = 1\nmodule.exports = one\n')
  write(dir, 'tools/script.cjs', 'return;\n')

  const result = runIn(dir)
  assert.equal(result.status, 0, result.stderr)
})

test('check-syntax fails on ESM, CJS, ignored vendor, bad package, and dangling symlink errors, naming each file', () => {
  const dir = tempRoot('monoplayer-syntax-bad-')
  write(dir, 'package.json', JSON.stringify({ type: 'module' }))
  write(dir, 'src/bad.mjs', 'export const broken = ;\n')
  write(dir, 'test/bad-test.mjs', 'export const broken = ;\n')
  write(dir, 'tools/bad-tool.cjs', 'const broken = ;\n')
  write(dir, 'src/legacy/package.json', JSON.stringify({ type: 'commonjs' }))
  write(dir, 'src/legacy/bad.js', 'const broken = ;\n')
  write(dir, 'src/panel/public/vendor/bad.min.js', 'function () {\n')
  write(dir, 'src/broken/package.json', '{ not json\n')
  write(dir, 'src/broken/file.js', 'export const ok = 1\n')
  fs.symlinkSync('missing-target.js', path.join(dir, 'src', 'dangling.js'))

  const result = runIn(dir)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /bad\.mjs:/, 'the ESM file is named')
  assert.match(result.stderr, /bad-test\.mjs:/, 'the default test root is checked')
  assert.match(result.stderr, /bad-tool\.cjs:/, 'the default tools root checks CJS too')
  assert.match(result.stderr, /bad\.js:/, 'the CJS file is named')
  assert.match(result.stderr, /bad\.min\.js:/, 'the ignored vendor file is not skipped')
  assert.match(result.stderr, /broken\/file\.js: cannot read .*broken\/package\.json/, 'a malformed package file fails instead of guessing CJS')
  assert.match(result.stderr, /dangling\.js: ENOENT/, 'a dangling symlink fails instead of being skipped')

  const missing = runIn(dir, 'does-not-exist')
  assert.equal(missing.status, 1, missing.stderr)
  assert.match(missing.stderr, /path does not exist: does-not-exist/, 'a missing root fails instead of checking nothing')
})
