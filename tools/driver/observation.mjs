#!/usr/bin/env node
// Read one observation log the driver mod wrote, one line per sample (#1212).
//
//   node tools/driver/observation.mjs <file>            one line per sample
//   node tools/driver/observation.mjs <file> --raw      the records themselves, unchanged
//   node tools/driver/observation.mjs <file> --limit 50 the last 50 samples
//   node tools/driver/observation.mjs --limits           what one record cannot say
//
// The mod writes the file at the path its `watch` op answers with, under the instance's own
// directory. tools/driver/README.md carries the scp line for the host this lane installs on, and
// this file names no path of its own: a second copy of it is a command that rots on its own.
//
// The reader is src/driver/observation.js, which holds the line format and the limits of what a
// record can say. A line that will not parse is counted on stderr and skipped, because a client
// killed mid-write leaves one and the rest of the session is worth reading.
import { readFileSync } from 'node:fs'

import { describeSample, lastSamples, readObservation, SAMPLE_LIMITS } from '../../src/driver/observation.js'

const args = process.argv.slice(2)
let raw = false
let limit = null
const positional = []
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--raw') {
    raw = true
  } else if (args[i] === '--limit') {
    limit = args[i + 1]
    i += 1
  } else if (args[i] === '--limits') {
    for (const line of SAMPLE_LIMITS) console.log('- ' + line)
    process.exit(0)
  } else if (args[i].startsWith('--')) {
    console.error('usage: observation.mjs <file> [--raw] [--limit <n>] [--limits]')
    process.exit(2)
  } else {
    positional.push(args[i])
  }
}

if (positional.length !== 1) {
  console.error('usage: observation.mjs <file> [--raw] [--limit <n>] [--limits]')
  process.exit(2)
}

let text
try {
  text = readFileSync(positional[0], 'utf8')
} catch (error) {
  console.error('observation: ' + error.message)
  process.exit(1)
}

const reading = lastSamples(readObservation(text), limit)
if (raw) {
  for (const record of reading.records) console.log(JSON.stringify(record))
} else {
  for (const record of reading.records) console.log(describeSample(record))
}
// Never silent: a session read short must say it read short, and a file with no record is a
// session nobody armed rather than a client that did nothing.
if (reading.skipped > 0) {
  console.error('observation: ' + reading.skipped + ' line(s) did not parse and were skipped')
}
if (reading.records.length === 0) {
  console.error('observation: no sample in ' + positional[0] + '. The recorder is armed by a caller and is off by default: watch start arms it.')
}
