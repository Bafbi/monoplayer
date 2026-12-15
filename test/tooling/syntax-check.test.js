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
const run = (...args) => spawnSync(process.execPath, [
  '--disable-warning=ExperimentalWarning',
  '--experimental-vm-modules',
  TOOL,
  ...args
], { encoding: 'utf8' })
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

  const result = run(dir)
  assert.equal(result.status, 0, result.stderr)
})

test('check-syntax fails on ESM, CJS, and ignored vendor syntax errors, naming each file', () => {
  const dir = tempRoot('monoplayer-syntax-bad-')
  write(dir, 'package.json', JSON.stringify({ type: 'module' }))
  write(dir, 'src/bad.mjs', 'export const broken = ;\n')
  write(dir, 'src/legacy/package.json', JSON.stringify({ type: 'commonjs' }))
  write(dir, 'src/legacy/bad.js', 'const broken = ;\n')
  write(dir, 'src/panel/public/vendor/bad.min.js', 'function () {\n')

  const result = run(dir)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /bad\.mjs:/, 'the ESM file is named')
  assert.match(result.stderr, /bad\.js:/, 'the CJS file is named')
  assert.match(result.stderr, /bad\.min\.js:/, 'the ignored vendor file is not skipped')
})
