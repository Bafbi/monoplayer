// #992: a file under testdata/ named `*-witness.json` is a claim that a manual proof was taken,
// and until this file nothing read one. `.gitignore` re-includes that name (#946) so a signed
// record outlives the machine that took it — and the same name, in the same directory, holds the
// document the writer emits before anybody has looked, with every row `pending`. A reader finds a
// file where evidence should be, and the failure is quiet: the file exists, so nothing looks
// missing.
//
// So the scan is here, and the rules are not. Each document goes to the verifier its own lane
// already has: `verifyWitness` is what `--verify` runs for the dev lane (#945), and
// `verifyUnmoddedWitness` is what `--verify-g0` runs for the G0 lane (#964). The pending row, the
// placeholder evidence, the `completed` flag that disagrees with its rows, and the cluster lane a
// G0 witness is bound by (#939) are those two functions' rules, read here at the one place they
// live. A copy of them in this directory would be a second home for a rule the operator's own
// command answers with, and the two would drift the day one moved.
//
// The lane is dispatched by the file name, because that is the one thing about a committed witness
// no verifier reads. `--verify` and `--verify-g0` are told which file to open; a checkout is not,
// so a witness filed under the other lane's name sends a reader to the wrong document. The two
// names are the modules' own constants, so a renamed witness reaches this table instead of leaving
// it naming a file nobody writes.
//
// Absence is not a refusal. A checkout with no witness has not taken the run, and today's tree is
// one: a guard that failed on absence would red every fresh clone. What this refuses is a witness
// that is present and unfinished.
//
// It reads the filesystem and never git, so a witness staged for a commit reds the gate before it
// lands — the half of the rule a commit-time check could not reach.
//
// Nothing here opens a socket or reaches a cluster: every case reads a file.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WITNESS_COMMIT, WITNESS_LANE, WITNESS_WRITE, verifyWitness } from '../../src/driver/dev-proof.js'
import { UNMODDED_WITNESS_FILE, UNMODDED_WITNESS_LANE, verifyUnmoddedWitness } from '../../src/driver/checks.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

// Every lane a committed witness can belong to: the name the writer gives its file, the lane the
// document inside has to name, the verifier that decides whether it is finished, and where the
// person's own copy lives — the side of the claim that is not in the tree.
const LANES = Object.freeze([
  {
    file: path.posix.basename(WITNESS_COMMIT),
    lane: WITNESS_LANE,
    verify: document => verifyWitness(document),
    own: 'the reader\'s own copy at ' + WITNESS_WRITE + ', which git does not keep'
  },
  {
    file: UNMODDED_WITNESS_FILE,
    lane: UNMODDED_WITNESS_LANE,
    verify: document => verifyUnmoddedWitness(document),
    own: 'the checklist `node src/driver/run.js --lane unmodded` writes, which git does not keep'
  }
])

// The lane a committed witness belongs to, by its file name, or null for a name no lane writes.
const laneOf = file => LANES.find(entry => entry.file === path.posix.basename(file)) ?? null

// Every witness a tree holds, relative to it and sorted, in a subdirectory too: the record guard
// beside this one reads its pages the same way, so a record filed lower is covered rather than
// skipped.
function witnessFiles (dir) {
  return fs.readdirSync(dir, { recursive: true })
    .map(name => String(name).split(path.sep).join('/'))
    .filter(name => name.endsWith('-witness.json'))
    .sort()
}

// The path a refusal names: the repo's own files as a reader would type them, and a fixture's
// absolute, because a path outside the tree has no useful relative form.
function named (at) {
  const relative = path.relative(ROOT, at)
  return relative.startsWith('..') ? at : relative
}

// The sentence either side of the claim is edited from: the file in the tree, or the run that has
// not finished yet. Both are named, because a refusal that only said "not finished" leaves the
// reader deciding whether the record or the run is wrong.
const sides = lane =>
  'Edit one side or the other: finish ' + lane.own + ' and copy it here again — or delete this file, ' +
  'and leave the claim to the runbook until the run is taken.'

// One committed witness, read against its own lane's rule. Returns the refusal as one sentence, or
// null when the document is a finished witness this lane can claim.
//
// `file` is the path a reader is sent to, and it is the argument the lane is dispatched on.
function checkWitness (file, document) {
  const lane = laneOf(file)
  if (lane === null) {
    return file + ' is a witness no lane in this repo writes: a committed witness sits in testdata/ ' +
      'and is named `' + LANES.map(entry => entry.file).join('` or `') +
      '`, each name its own lane\'s (#946)'
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return file + ' is not a witness document: a witness is the JSON object `--verify` reads, and this ' +
      'file holds ' + (document === null ? 'null' : Array.isArray(document) ? 'a list' : typeof document)
  }
  // The file name is the lane, and the document says which lane it is about. When the two disagree
  // one of them is wrong, and no verifier can say which: this is the binding #939 makes for a G0
  // witness's cluster lane, one level up, where the operator's own command does the comparing.
  if (document.lane !== lane.lane) {
    return file + ' names lane ' + JSON.stringify(document.lane ?? null) + ', and its file name puts it in lane "' +
      lane.lane + '": a reader looking for one lane\'s witness would find the other\'s. Rename the file to the ' +
      'lane the document names, or record the witness the file name claims. ' + sides(lane)
  }
  const verdict = lane.verify(document)
  if (verdict.ok) return null
  return file + ' holds a witness that is not finished: ' + verdict.reason + '. ' + sides(lane)
}

// Every witness under `dir`, and every refusal it earns. `checked` is how many documents the scan
// read: a case reports it, so a scan that read nothing is not the same answer as a tree with
// nothing to read.
export function checkTestdata (dir) {
  const files = witnessFiles(dir)
  const refusals = []
  for (const file of files) {
    const at = path.join(dir, file)
    let document
    try {
      document = JSON.parse(fs.readFileSync(at, 'utf8'))
    } catch (error) {
      // A committed witness that does not parse is not evidence either: the command that reads it
      // says "the witness file is missing or is not a document", and so does this.
      refusals.push(named(at) + ' is a witness file that is not JSON: ' + (error?.message ?? String(error)) +
        '. A witness is the document \`--verify\` reads, so write it as it was generated, or delete it')
      continue
    }
    const refusal = checkWitness(named(at), document)
    if (refusal !== null) refusals.push(refusal)
  }
  return { ok: refusals.length === 0, dir, files, checked: files.length, refusals }
}
