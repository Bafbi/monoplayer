#!/usr/bin/env node
// One-process syntax check for the lint rung (#1280). The old stage spawned one
// `node --check` per file. Passing several files to one `node --check` invocation
// checks only the first, so this tool walks the same `src`, `test` and `tools`
// trees and parses every .js, .mjs and .cjs entry in one Node process.
//
// ESM uses vm.SourceTextModule and CJS uses vm.compileFunction, so both module
// systems keep the parse behaviour Node gives them: a .mjs file is a module, a
// .cjs file is CommonJS, and a .js file follows the nearest package.json's
// `type`, defaulting to CommonJS when there is no package file. Call it with
// --experimental-vm-modules (and --disable-warning=ExperimentalWarning for clean
// output). Every file produces one error line on failure, and no file is skipped.
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { pathToFileURL } from 'node:url'

const SOURCE = /\.(?:js|mjs|cjs)$/
const DEFAULT_ROOTS = ['src', 'test', 'tools']

function moduleTypeOf (file) {
  const ext = path.extname(file)
  if (ext === '.mjs') return 'module'
  if (ext === '.cjs') return 'commonjs'
  let dir = path.dirname(path.resolve(file))
  for (;;) {
    const pkg = path.join(dir, 'package.json')
    if (fs.existsSync(pkg)) {
      let parsed
      try {
        parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'))
      } catch (error) {
        throw new Error('cannot read ' + pkg + ': ' + String(error?.message ?? error))
      }
      const type = parsed?.type
      if (type === 'module') return 'module'
      if (type === undefined || type === 'commonjs') return 'commonjs'
      throw new Error('unsupported package type ' + JSON.stringify(type) + ' in ' + pkg)
    }
    const parent = path.dirname(dir)
    if (parent === dir) return 'commonjs'
    dir = parent
  }
}

function filesUnder (root) {
  const found = []
  if (!fs.existsSync(root)) throw new Error('path does not exist: ' + root)
  const stat = fs.statSync(root)
  if (stat.isFile()) return SOURCE.test(root) ? [root] : found
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const name = path.join(root, entry.name)
    if (entry.isDirectory()) found.push(...filesUnder(name))
    else if (SOURCE.test(entry.name)) {
      // find listed a symlinked .js entry too; follow it to a file, but keep
      // find's rule of not descending a symlinked directory.
      const target = fs.statSync(name, { throwIfNoEntry: false })
      if (target?.isFile()) found.push(name)
    }
  }
  return found
}

function checkFile (file) {
  const source = fs.readFileSync(file, 'utf8')
  // Node accepts a hashbang on the first line of a script or module; both vm
  // constructors expect that line to be a comment instead.
  const text = source.startsWith('#!') ? '//' + source.slice(2) : source
  if (moduleTypeOf(file) === 'module') {
    if (typeof vm.SourceTextModule !== 'function') {
      throw new Error('run with --experimental-vm-modules to parse ESM files')
    }
    new vm.SourceTextModule(text, { identifier: file })
  } else {
    vm.compileFunction(text, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file })
  }
}

function checkSyntax (roots) {
  const files = roots.flatMap(filesUnder).sort()
  const errors = []
  for (const file of files) {
    try {
      checkFile(file)
    } catch (error) {
      errors.push({ file, message: String(error?.message ?? error) })
    }
  }
  return { files, errors }
}

function main (argv = []) {
  const roots = argv.length > 0 ? argv : DEFAULT_ROOTS
  let errors
  try {
    errors = checkSyntax(roots).errors
  } catch (error) {
    process.stderr.write(String(error?.message ?? error) + '\n')
    return 1
  }
  for (const { file, message } of errors) process.stderr.write(file + ': ' + message + '\n')
  return errors.length === 0 ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
