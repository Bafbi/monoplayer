// Token-cache custody for puppet accounts.
//
// The refresh token is the password. This module owns the file custody:
//   - one account directory (default `.secrets/accounts/<uuid>/`), mode 0700,
//   - readable cache files (`<family>-cache.json`) written 0600 via temp-file
//     + fsync + rename (atomic),
//   - one writer lock per account so exactly one process ever rotates a
//     token,
//   - a profile (`profile.json`) carrying uuid/name/alias/authTitle, never
//     token values,
//   - a path-only API: callers pass directories and receive file paths,
//     never cached token values.
//
// The factory returned by createAtomicCacheFactory satisfies the
// prismarine-auth Cache contract ({ getCached, setCached, setCachedPartial,
// reset }). prismarine-auth only computes a filename when the `cache`
// argument is a string; when it is a function the library calls it with
// `{ cacheName, username }` and uses whatever cache object we return
// (node_modules/prismarine-auth/src/MicrosoftAuthFlow.js:44-70). Our factory
// therefore owns the path and writes readable names.
//
// One-release compatibility: old custody directories used
// `<sha1(username).slice(0,6)>_<cacheName>-cache.json`. cache.file is readable
// now, and the factory adopts a legacy hashed file on first touch (same-dir
// rename, atomic). Writes always use the readable name.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import { normalizeUuid } from './util.js'

export const PRISMARINE_CACHE_IDS = ['msal', 'live', 'sisu', 'xbl', 'bed', 'mca', 'mcs', 'pfb']

export const PROFILE_FILE = 'profile.json'
export const LEGACY_PROFILE_FILE = 'identity.meta.json'
export const WRITER_LOCK_FILE = 'writer.lock'

export const CACHE_DIR_MODE = 0o700
export const CACHE_FILE_MODE = 0o600

// sha1 hex prefix — the name prismarine-auth's own FileCache writes.
export function cacheIdHash (username) {
  return crypto.createHash('sha1').update(String(username ?? ''), 'binary').digest('hex').slice(0, 6)
}

function assertCacheName (cacheName) {
  if (!PRISMARINE_CACHE_IDS.includes(cacheName)) {
    throw new Error(`Cannot compute a cache path for unknown cache ID: '${cacheName}'`)
  }
}

// Readable cache location: `<dir>/<family>-cache.json`.
export function cacheFilePath (dir, cacheName) {
  assertCacheName(cacheName)
  return path.join(String(dir ?? ''), `${cacheName}-cache.json`)
}

// Legacy hashed location, kept for migration and one-release adoption only.
export function legacyCacheFilePath (dir, username, cacheName) {
  assertCacheName(cacheName)
  return path.join(String(dir ?? ''), `${cacheIdHash(username)}_${cacheName}-cache.json`)
}

// Create the custody directory if missing and force 0700 when we can (an
// existing directory installed with looser mode is the operator's problem,
// but we still record mode in status).
export function ensureCacheDir (dir) {
  fs.mkdirSync(String(dir), { recursive: true, mode: CACHE_DIR_MODE })
  try { fs.chmodSync(String(dir), CACHE_DIR_MODE) } catch { /* best effort */ }
  return String(dir)
}

export function dirMode (dir) {
  try {
    return (fs.statSync(String(dir)).mode & 0o777).toString(8)
  } catch {
    return null
  }
}

function safeJson (readFile, file) {
  try {
    return JSON.parse(String(readFile(file, 'utf8')))
  } catch {
    return null
  }
}

// Canonical profile shape. Unknown fields are dropped; token values are never
// part of a profile.
function normalizeProfile (raw) {
  const uuid = normalizeUuid(raw?.uuid)
  if (!uuid) return null
  const profile = {
    version: Number.isInteger(raw.version) ? raw.version : 1,
    uuid,
    name: typeof raw.name === 'string' ? raw.name : null,
    alias: typeof raw.alias === 'string' ? raw.alias : null,
    authTitle: typeof raw.authTitle === 'string' ? raw.authTitle : null,
    deviceType: typeof raw.deviceType === 'string' ? raw.deviceType : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  }
  if (typeof raw.createdAt === 'string') profile.createdAt = raw.createdAt
  if (typeof raw.migratedAt === 'string') profile.migratedAt = raw.migratedAt
  if (typeof raw.migratedFrom === 'string') profile.migratedFrom = raw.migratedFrom
  return profile
}

// Read the account profile. Try profile.json first; fall back to the legacy
// identity.meta.json (mapping its `account` field to `alias`). Bad JSON or a
// missing uuid yields null. Never writes.
export function readProfile (dir, { readFile = fs.readFileSync } = {}) {
  const fromProfile = normalizeProfile(safeJson(readFile, path.join(String(dir), PROFILE_FILE)))
  if (fromProfile) return fromProfile

  const meta = safeJson(readFile, path.join(String(dir), LEGACY_PROFILE_FILE))
  if (!meta) return null
  return normalizeProfile({
    uuid: meta.uuid,
    name: meta.name,
    alias: meta.alias ?? meta.account ?? null,
    authTitle: meta.authTitle,
    deviceType: meta.deviceType,
    updatedAt: meta.updatedAt,
    createdAt: meta.createdAt,
    migratedAt: meta.migratedAt,
    migratedFrom: meta.migratedFrom,
  })
}

function definedEntries (value) {
  return Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined)
}

// Atomic 0600 profile write. Merges with the existing profile so a refresh
// that supplies only uuid/name/authTitle keeps alias/version/createdAt and
// migration provenance. A uuid change is refused unless the caller opts in.
export function writeProfile (dir, profile, { allowUuidChange = false, now = Date.now, ...writeOpts } = {}) {
  const uuid = normalizeUuid(profile?.uuid)
  if (!uuid) {
    throw new Error('refusing to write a profile without a normalized uuid')
  }
  const existing = readProfile(dir)
  if (existing && existing.uuid !== uuid && !allowUuidChange) {
    throw new Error(`refusing to change profile uuid from ${existing.uuid} to ${uuid}`)
  }
  const merged = {
    ...(existing ?? {}),
    ...Object.fromEntries(definedEntries(profile)),
    uuid,
  }
  merged.version = Number.isInteger(merged.version) ? merged.version : 1
  merged.updatedAt = typeof profile.updatedAt === 'string'
    ? profile.updatedAt
    : new Date(now()).toISOString()
  if (!merged.createdAt) merged.createdAt = existing?.createdAt ?? merged.updatedAt
  const normalized = normalizeProfile(merged)
  ensureCacheDir(dir)
  atomicWriteFile(path.join(String(dir), PROFILE_FILE), JSON.stringify(normalized), writeOpts)
  return normalized
}

// One cache-file read for exactly one cache family. Readable name first, then
// the legacy hashed name. Returns the parsed JSON object or null. This is the
// *meta* reading API for status; callers must never log the returned object
// raw (it contains tokens when the cache is warm — status picks only
// expiry/obtain fields out of it).
export function readCacheFile (dir, username, cacheName, readFile = fs.readFileSync) {
  const candidates = [cacheFilePath(dir, cacheName)]
  if (username !== null && username !== undefined) {
    candidates.push(legacyCacheFilePath(dir, username, cacheName))
  }
  for (const file of candidates) {
    const parsed = safeJson(readFile, file)
    if (parsed !== null) return parsed
  }
  return null
}

// Atomic JSON write: temp file in the same directory (mode 0600), fsync,
// rename over the target. `beforeRename` is a test hook that may throw to
// simulate a crash mid-write; the previous cache file must survive.
export function atomicWriteFile (file, data, { beforeRename = null, mode = CACHE_FILE_MODE, writeFileSync = fs.writeFileSync, open = fs.openSync, close = fs.closeSync, fsync = fs.fsyncSync, rename = fs.renameSync, unlink = fs.unlinkSync } = {}) {
  const dir = path.dirname(String(file))
  const tmp = path.join(dir, `.${path.basename(String(file))}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`)
  let fd = null
  try {
    fd = open(tmp, 'wx', mode)
    writeFileSync(fd, data)
    fsync(fd)
    if (beforeRename) beforeRename({ tmp })
    rename(tmp, String(file))
  } catch (error) {
    // Do not leave temp-file orphans behind on failed custody writes.
    try { if (!error?.alreadyRenamed) unlink(tmp) } catch { /* best effort */ }
    throw error
  } finally {
    if (fd !== null) {
      try { close(fd) } catch { /* best effort */ }
    }
  }
  // rename preserves the mode bit we opened with; chmod defensively anyway.
  try { fs.chmodSync(String(file), mode) } catch { /* best effort */ }
  return tmp // already gone after a successful rename; returned for tests
}

// Cache factory compatible with prismarine-auth's Authflow `cache` argument:
// Authflow calls it with { cacheName, username } for each of the cache
// families it manages. Writes always use the readable name. On the first
// getCached/setCached for a family, a legacy hashed file (if present and the
// readable file is absent) is renamed into place — same directory, atomic.
export function createAtomicCacheFactory ({ dir, create = true, legacyAccount = null, beforeRename = null, now = Date.now } = {}) {
  if (create) ensureCacheDir(dir)
  return function cacheFactory ({ username, cacheName }) {
    const file = cacheFilePath(dir, cacheName)
    const legacyUser = legacyAccount ?? username
    const legacyFile = legacyUser === null || legacyUser === undefined
      ? null
      : legacyCacheFilePath(dir, legacyUser, cacheName)
    let adopted = false
    let memory

    function adoptLegacy () {
      if (adopted) return
      adopted = true
      if (!legacyFile || legacyFile === file) return
      try {
        if (!fs.existsSync(file) && fs.existsSync(legacyFile)) {
          if (create) ensureCacheDir(dir)
          fs.renameSync(legacyFile, file)
          try { fs.chmodSync(file, CACHE_FILE_MODE) } catch { /* best effort */ }
        }
      } catch {
        // Adoption is best effort; a read then starts empty and a write uses
        // the readable name anyway.
      }
    }

    const legit = {
      async reset () {
        adoptLegacy()
        memory = {}
        if (create) ensureCacheDir(dir)
        atomicWriteFile(file, JSON.stringify({}), { beforeRename })
        return memory
      },
      async getCached () {
        adoptLegacy()
        if (memory === undefined) {
          try {
            memory = JSON.parse(fs.readFileSync(file, 'utf8'))
          } catch {
            return legit.reset()
          }
        }
        return memory
      },
      async setCached (value) {
        adoptLegacy()
        memory = value ?? {}
        if (create) ensureCacheDir(dir)
        atomicWriteFile(file, JSON.stringify(memory), { beforeRename })
        return memory
      },
      async setCachedPartial (value) {
        const current = await legit.getCached()
        return legit.setCached({ ...current, ...value })
      },
    }
    // Path-only introspection surface (never the value):
    legit.file = file
    legit.cacheName = cacheName
    legit.username = String(username ?? '')
    legit.now = now
    return legit
  }
}

export function listCacheFiles (dir) {
  let entries
  try {
    entries = fs.readdirSync(String(dir))
  } catch {
    return []
  }
  return entries
    .filter(name => name.endsWith('-cache.json') || name === WRITER_LOCK_FILE || name === PROFILE_FILE || name === LEGACY_PROFILE_FILE)
    .map(name => {
      const full = path.join(String(dir), name)
      let stat = null
      try { stat = fs.statSync(full) } catch { return null }
      return { name, file: full, bytes: stat.size, mtimeIso: new Date(stat.mtimeMs).toISOString() }
    })
    .filter(Boolean)
}

// Compatibility aliases: old callers read/write identity.meta.json through
// these. Both now go through the profile, so a refresh cannot fork the
// identity record into two files. readIdentityMeta still falls back to a
// pre-migration identity.meta.json (readProfile does that).
export function readIdentityMeta (dir, readFile = fs.readFileSync) {
  return readProfile(dir, { readFile })
}

export function writeIdentityMeta (dir, meta, opts = {}) {
  return writeProfile(dir, meta, opts)
}

// ---------------------------------------------------------------------------
// The one-writer lock
// ---------------------------------------------------------------------------

// The refresh token is rolling/single-use: two refreshers race and can leave
// every cached value invalid (`invalid_grant`). The proxy (later workstream)
// is the only writer while it runs; the CLI's device-code / --refresh paths
// acquire this lock and refuse while it is held. Locks live inside the
// account directory, so account A's lock never blocks account B.

// One pid, one process per boot (#1120). A pid alone cannot answer "is the writer still
// there": the proxy is pid 1 inside its container, so after an OOM-killed container is
// restarted in place, pid 1 exists again and `process.kill(1, 0)` answers for the new
// process, not the dead one. Every dial failed until somebody deleted the pod.
//
// The lock therefore records the writer's own start time, read from the kernel: field 22
// of `/proc/<pid>/stat`, in clock ticks since boot. Two live processes on one boot never
// share a pid *and* a start tick, so the pair names one process or nobody. That answers
// the outage: the file names this pid, and the start tick in it is not this process's.
// `scripts/online-cluster.sh` reads that file's state field, because a zombie still
// answers `kill -0`; the tick is this module's own.
//
// Ticks count from this boot, so the pair is only compared within one. A lock from before
// this boot carries a larger tick than anything here, so it is held, never taken — the
// safe direction, and an init container is what clears it. Two machines on one account
// directory would be the other direction, and a lock taken by a live writer there would
// look dead; the one-replica Recreate rule in the manifest is what rules that out.
//
// What it cannot decide, it refuses: a lock with no start time that does not predate this
// process, a damaged file, a pid this process may not read. The cost of a wrong "free" is
// two writers rotating one rolling token chain; the cost of a wrong "held" is a refusal an
// operator can see (the holder's pid, and now its start time, are in the file and in
// `status`). So the rule only says `stale` when it can prove it, and every other answer
// keeps the lock.
// Field 22 of `/proc/<pid>/stat`, counted after the comm field that ends at the last ')'.
const PROCESS_START_FIELD_INDEX = 19

export function readProcessStat (pid, { readFile = fs.readFileSync } = {}) {
  let raw
  try {
    raw = String(readFile(`/proc/${pid}/stat`, 'utf8'))
  } catch (error) {
    return { readable: false, gone: error?.code === 'ENOENT', state: null, startedAt: null }
  }
  // The comm field is parenthesised and may hold spaces and parentheses, so the fields
  // after it are read from the last ')' — the parse `scripts/online-cluster.sh` uses.
  const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ')
  return {
    readable: true,
    gone: false,
    state: fields[0] ?? null,
    startedAt: fields[PROCESS_START_FIELD_INDEX] ?? null,
  }
}

// This process as a lock owner: the pid, the kernel's start tick when there is a /proc to
// read, and a wall clock for the lock files written before the start tick was recorded.
export function describeProcess ({
  pid = process.pid,
  now = Date.now,
  uptime = () => process.uptime(),
  readStat = readProcessStat,
} = {}) {
  const stat = readStat(pid)
  return {
    pid,
    startedAt: stat.readable && typeof stat.startedAt === 'string' ? stat.startedAt : null,
    startedAtMs: now() - Math.round(uptime() * 1000),
  }
}

// One identity per process, so two lock objects in one process agree about it.
let selfIdentity = null
export function processIdentity () {
  if (selfIdentity === null) selfIdentity = describeProcess()
  return selfIdentity
}

// #1120: the word a refused dial carries, and the reader that gets it back. The writer
// lock is per account directory, so a refusal means this lane cannot touch that account
// yet — not that the server the player picked failed to answer. It lives here, with the
// lock whose refusals it names, so the next reason `acquire()` can return has one home.
export const CUSTODY_LOCK_HELD = 'custody_writer_lock_held'

export function custodyRefusalOf (error) {
  if (error?.code !== CUSTODY_LOCK_HELD) return null
  const holder = error.custody?.holder ?? null
  return {
    reason: typeof error.custody?.reason === 'string' ? error.custody.reason : 'writer_lock_held',
    pid: typeof holder?.pid === 'number' ? holder.pid : null,
    acquiredAt: typeof holder?.acquiredAt === 'string' ? holder.acquiredAt : null,
  }
}

function isPidAlive (pid) {
  if (typeof pid !== 'number' || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) {
    return error.code === 'EPERM' // exists, we cannot signal it: treat as alive
  }
}

// What a lock on disk says about its owner, from the point of view of the process that is
// asking. `stale` is the only verdict that lets a writer take the file.
export function assessHolder (holder, {
  self = processIdentity(),
  isProcessAlive = isPidAlive,
  readStat = readProcessStat,
} = {}) {
  if (!holder) return { stale: false, reason: 'unreadable' }

  // A lock that recorded the writer's start tick cannot be argued with.
  if (typeof holder.startedAt === 'string') {
    const stat = readStat(holder.pid)
    if (!stat.readable) {
      // No /proc to read, or a pid this process may not inspect. Only a pid the kernel
      // says is gone is stale; anything else keeps the lock.
      return stat.gone
        ? { stale: true, reason: 'pid_gone' }
        : { stale: false, reason: 'pid_unreadable' }
    }
    if (stat.state === 'Z') return { stale: true, reason: 'pid_zombie' }
    if (String(stat.startedAt) === String(holder.startedAt)) return { stale: false, reason: 'same_process' }
    // The tick counter only grows on one boot, so a holder that started before the
    // process now holding the pid is a writer that died and lost the pid to it.
    const held = Number(holder.startedAt)
    const seen = Number(stat.startedAt)
    if (Number.isFinite(held) && Number.isFinite(seen) && held < seen) {
      return { stale: true, reason: 'pid_reused' }
    }
    // A holder that claims to have started after the occupant cannot have died before
    // it on this boot: the file is a pid from somewhere this process cannot see — another
    // pid namespace, another machine — so it settles nothing.
    return { stale: false, reason: 'pid_foreign' }
  }

  // A lock from before the start tick was recorded — the file the outage left. It names
  // the pid this process has now; if it was acquired before this process started, its
  // writer was an earlier process that held the same pid.
  if (holder.pid === self.pid) {
    const acquired = Date.parse(holder.acquiredAt ?? '')
    if (Number.isFinite(acquired) && acquired < self.startedAtMs) {
      return { stale: true, reason: 'acquired_before_start' }
    }
    return { stale: false, reason: 'pid_undecided' }
  }

  return isProcessAlive(holder.pid)
    ? { stale: false, reason: 'pid_alive' }
    : { stale: true, reason: 'pid_gone' }
}

export function createWriterLock ({
  dir,
  name = WRITER_LOCK_FILE,
  now = Date.now,
  identity = null,
  // Injectable staleness reads, so a test can drive every case without a /proc of its own.
  isProcessAlive = isPidAlive,
  readStat = readProcessStat,
  open = fs.openSync,
  close = fs.closeSync,
  unlink = fs.unlinkSync,
} = {}) {
  const file = path.join(String(dir), name)
  const self = identity ?? processIdentity()
  // The id of the lock this instance currently owns (per-instance, so two
  // lock objects in one process still cannot release each other).
  let mine = null

  function readHolder () {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      return raw && typeof raw.pid === 'number' ? raw : null
    } catch {
      return null
    }
  }

  function assess (holder) {
    return assessHolder(holder, { self, isProcessAlive, readStat })
  }

  function isHeld () {
    if (!fs.existsSync(file)) return false
    // A damaged lock is held: assess() answers 'unreadable', and only 'stale' frees it.
    return assess(readHolder()).stale !== true
  }

  function takeStaleLock () {
    const holder = readHolder()
    const verdict = assess(holder)
    if (verdict.stale !== true) return null
    try { unlink(file) } catch { /* someone else may have removed it */ }
    return { holder, reason: verdict.reason }
  }

  function acquire () {
    let tookOver = null
    if (fs.existsSync(file)) {
      tookOver = takeStaleLock()
      if (tookOver === null && fs.existsSync(file)) {
        // Still present: someone holds it.
        const holder = readHolder()
        return { ok: false, reason: 'writer_lock_held', holder, verdict: assess(holder).reason, file }
      }
    }
    const ownerId = crypto.randomUUID()
    const acquiredAt = new Date(now()).toISOString()
    const holder = { pid: self.pid, id: ownerId, acquiredAt, startedAt: self.startedAt }
    let fd = null
    try {
      fd = open(file, 'wx', CACHE_FILE_MODE)
      fs.writeFileSync(fd, JSON.stringify(holder))
    } catch (error) {
      if (fd !== null) try { close(fd) } catch { /* ignore */ }
      fd = null
      if (error.code === 'EEXIST') {
        const current = readHolder()
        return { ok: false, reason: 'writer_lock_held', holder: current, verdict: assess(current).reason, file }
      }
      throw error
    } finally {
      if (fd !== null) close(fd)
    }
    mine = ownerId
    return { ok: true, holder, tookOver, file }
  }

  // Ownership-checked release: a party that does not own the lock must not
  // delete another writer's lock. Ownership is tracked per lock instance, so
  // even two lock objects in one process cannot release each other.
  function release () {
    if (!fs.existsSync(file)) {
      mine = null
      return { ok: false, reason: 'lock_not_present' }
    }
    const holder = readHolder()
    if (holder && holder.id !== mine) {
      return { ok: false, reason: 'lock_owned_by_other', holder }
    }
    try { unlink(file) } catch (error) {
      return { ok: false, reason: `unlink_failed: ${error.code ?? error.message}` }
    }
    mine = null
    return { ok: true }
  }

  return { file, acquire, release, isHeld, holder: readHolder }
}

// Everything the rest of the auth slice needs, under one custody object.
// Path-only: no token value ever leaves this module through its surface.
//
// create=false is the read-only mode: it never creates the directory (status
// and live inspection must not mkdir) and ensure() is a no-op.
export function createTokenCustody ({ account = null, dir, uuid = null, create = true, legacyAccount = account } = {}) {
  const resolvedDir = String(dir)
  if (create) ensureCacheDir(resolvedDir)

  const explicitUuid = uuid === null || uuid === undefined ? null : normalizeUuid(uuid)
  if (uuid !== null && uuid !== undefined && !explicitUuid) {
    throw new Error(`createTokenCustody received an invalid uuid: ${JSON.stringify(uuid)}`)
  }
  const existingProfile = readProfile(resolvedDir)
  const base = path.basename(resolvedDir)
  const baseUuid = normalizeUuid(base)
  const canonicalBaseUuid = baseUuid !== null && base === baseUuid ? baseUuid : null
  const derivedUuid = explicitUuid ?? existingProfile?.uuid ?? canonicalBaseUuid

  const writerLock = createWriterLock({ dir: resolvedDir })
  const profile = {
    read: () => readProfile(resolvedDir),
    write: (next, opts) => writeProfile(resolvedDir, next, opts),
  }

  return {
    account,
    uuid: derivedUuid,
    dir: resolvedDir,
    ensure: () => (create ? ensureCacheDir(resolvedDir) : resolvedDir),
    cacheFile: (cacheName) => cacheFilePath(resolvedDir, cacheName),
    legacyCacheFile: (cacheName) => legacyCacheFilePath(resolvedDir, legacyAccount ?? account ?? '', cacheName),
    cacheFactory: createAtomicCacheFactory({ dir: resolvedDir, create, legacyAccount }),
    listFiles: () => listCacheFiles(resolvedDir),
    readCache: (cacheName) => readCacheFile(resolvedDir, legacyAccount, cacheName),
    profile,
    // Compatibility surface used by msa.js/status.js today.
    identityMeta: {
      read: () => profile.read(),
      write: (meta, opts) => writeProfile(resolvedDir, meta, opts),
    },
    writerLock,
    mode: () => dirMode(resolvedDir),
  }
}
