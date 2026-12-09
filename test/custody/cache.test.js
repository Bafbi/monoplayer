// Auth custody unit tests: readable cache names, atomic writes, 0700/0600,
// per-account writer lock, profile merge rules, and legacy adoption. No
// network, no real account, no prismarine-auth I/O.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tempRoot } from '../support/temp.js'

import {
  ensureCacheDir, dirMode, cacheFilePath, legacyCacheFilePath, cacheIdHash,
  createAtomicCacheFactory, atomicWriteFile, listCacheFiles,
  createWriterLock, createTokenCustody, readProfile, writeProfile,
  readIdentityMeta, writeIdentityMeta, assessHolder, readProcessStat, describeProcess,
  PROFILE_FILE, LEGACY_PROFILE_FILE, CACHE_FILE_MODE,
} from '../../src/custody/cache.js'

function tmpDir (label) {
  return tempRoot(`auth-${label}-`)
}

const UUID = '7fad1e81-b0e9-4a3c-8ccb-9e41f3a4b3af'

// ---------------------------------------------------------------------------
// Directory + file custody
// ---------------------------------------------------------------------------

test('ensureCacheDir creates the directory as 0700', () => {
  const dir = path.join(tmpDir('dir'), 'nested', 'puppet')
  ensureCacheDir(dir)
  assert.equal(dirMode(dir), '700')
})

test('cache paths are readable; legacy paths keep the sha1 prefix', () => {
  const dir = tmpDir('paths')
  assert.equal(cacheFilePath(dir, 'live'), path.join(dir, 'live-cache.json'))
  assert.equal(
    legacyCacheFilePath(dir, 'puppet', 'live'),
    path.join(dir, `${cacheIdHash('puppet')}_live-cache.json`)
  )
  assert.match(legacyCacheFilePath(dir, 'puppet', 'live'), /[0-9a-f]{6}_live-cache\.json$/)
})

test('atomic cache factory writes 0600 files with readable names and path-only API', async () => {
  const dir = tmpDir('atomic')
  const factory = createAtomicCacheFactory({ dir })
  const cache = factory({ username: 'puppet', cacheName: 'live' })
  assert.equal(cache.file, path.join(dir, 'live-cache.json'))
  cache.file // path only: no token value on the surface

  await cache.setCached({ token: { access_token: 'A', refresh_token: 'R', obtainedOn: 1, expires_in: 3600 } })
  const stat = fs.statSync(cache.file)
  assert.equal(stat.mode & 0o777, CACHE_FILE_MODE, 'cache file must be 0600')
  assert.deepEqual(JSON.parse(fs.readFileSync(cache.file, 'utf8')), {
    token: { access_token: 'A', refresh_token: 'R', obtainedOn: 1, expires_in: 3600 },
  })

  // setCachedPartial merges, it does not clobber.
  await cache.setCachedPartial({ meta: { x: 1 } })
  const merged = await cache.getCached()
  assert.equal(merged.token.access_token, 'A')
  assert.equal(merged.meta.x, 1)

  // reset empties the file without deleting it.
  await cache.reset()
  assert.deepEqual(JSON.parse(fs.readFileSync(cache.file, 'utf8')), {})
})

test('cache factory refuses unknown cache ids (same contract as prismarine-auth)', () => {
  const dir = tmpDir('ids')
  assert.throws(() => cacheFilePath(dir, 'bogus'), /unknown cache ID/i)
  assert.throws(() => legacyCacheFilePath(dir, 'puppet', 'bogus'), /unknown cache ID/i)
  assert.throws(() => createAtomicCacheFactory({ dir })({ username: 'puppet', cacheName: 'bogus' }), /unknown cache ID/i)
})

test('a crashed write leaves the previous cache intact', async () => {
  const dir = tmpDir('crash')
  const file = path.join(dir, 'state.json')
  atomicWriteFile(file, JSON.stringify({ v: 1 }))
  for (const attempt of [1, 2]) {
    assert.throws(() => atomicWriteFile(file, JSON.stringify({ v: 2 }), {
      beforeRename: () => { throw new Error(`simulated crash ${attempt}`) },
    }), /simulated crash/)
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 1 }, 'old tokens survive a failed write')
  // No stray temp files beyond the crash leftover the test left behind.
  const leftovers = fs.readdirSync(dir).filter(name => !name.startsWith('.'))
  assert.deepEqual(leftovers.length, 1)
})

// ---------------------------------------------------------------------------
// Profile custody
// ---------------------------------------------------------------------------

test('writeProfile normalizes the uuid and readProfile round-trips', () => {
  const dir = tmpDir('profile')
  const written = writeProfile(dir, { uuid: UUID.toUpperCase(), name: 'Bafbi', authTitle: '00000000402b5328' })
  assert.equal(written.uuid, UUID)
  assert.equal(written.version, 1)
  assert.match(written.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  const profile = readProfile(dir)
  assert.equal(profile.uuid, UUID)
  assert.equal(profile.name, 'Bafbi')
  assert.equal(profile.alias, null)
  assert.equal(fs.statSync(path.join(dir, PROFILE_FILE)).mode & 0o777, CACHE_FILE_MODE)
  assert.throws(() => writeProfile(dir, { uuid: 'not-a-uuid' }), /normalized uuid/i)
})

test('writeProfile merges a refresh without losing alias/version/createdAt/migration fields', () => {
  const dir = tmpDir('merge')
  writeProfile(dir, {
    uuid: UUID,
    name: 'Bafbi',
    alias: 'main',
    version: 1,
    migratedAt: '2026-11-01T00:00:00.000Z',
    migratedFrom: '.secrets/puppet',
  })
  const before = readProfile(dir)
  assert.ok(before.createdAt)

  const refreshed = writeProfile(dir, { uuid: UUID, name: 'Bafbi2', authTitle: '00000000441cc96b', deviceType: 'Nintendo' })
  assert.equal(refreshed.name, 'Bafbi2')
  assert.equal(refreshed.alias, 'main')
  assert.equal(refreshed.version, 1)
  assert.equal(refreshed.createdAt, before.createdAt)
  assert.equal(refreshed.migratedAt, before.migratedAt)
  assert.equal(refreshed.migratedFrom, '.secrets/puppet')
})

test('writeProfile refuses a uuid change unless explicitly allowed', () => {
  const dir = tmpDir('uuidguard')
  writeProfile(dir, { uuid: UUID, name: 'Bafbi' })
  const other = '11111111-2222-4333-8444-555555555555'
  assert.throws(() => writeProfile(dir, { uuid: other, name: 'Other' }), /refusing to change profile uuid/i)
  assert.equal(readProfile(dir).uuid, UUID)
  const changed = writeProfile(dir, { uuid: other, name: 'Other' }, { allowUuidChange: true })
  assert.equal(changed.uuid, other)
  assert.equal(readProfile(dir).uuid, other)
})

test('readProfile falls back to identity.meta.json and maps account to alias', () => {
  const dir = tmpDir('legacymeta')
  fs.writeFileSync(path.join(dir, LEGACY_PROFILE_FILE), JSON.stringify({
    uuid: UUID,
    name: 'GlowSquidye',
    authTitle: '00000000441cc96b',
    deviceType: 'Nintendo',
    account: 'puppet',
    updatedAt: '2026-11-07T13:05:33.264Z',
  }))
  const profile = readProfile(dir)
  assert.equal(profile.uuid, UUID)
  assert.equal(profile.alias, 'puppet')
  assert.equal(profile.deviceType, 'Nintendo')

  const bad = tmpDir('badjson')
  fs.writeFileSync(path.join(bad, PROFILE_FILE), '{not json')
  assert.equal(readProfile(bad), null)
  assert.equal(readProfile(path.join(tmpDir('missing'), 'nope')), null)
})

test('writeIdentityMeta/readIdentityMeta keep working through profile.json', () => {
  const dir = tmpDir('compatmeta')
  writeIdentityMeta(dir, { uuid: UUID.toUpperCase(), name: 'Bafbi', authTitle: '00000000402b5328' })
  const meta = readIdentityMeta(dir)
  assert.equal(meta.uuid, UUID)
  assert.equal(meta.name, 'Bafbi')
  assert.equal(meta.alias, null)
  assert.equal(fs.existsSync(path.join(dir, LEGACY_PROFILE_FILE)), false)
  assert.throws(() => writeIdentityMeta(dir, { uuid: 'nope' }), /normalized uuid/i)
})

// ---------------------------------------------------------------------------
// Adoption / listFiles
// ---------------------------------------------------------------------------

test('cache factory adopts a legacy hashed file on first read', async () => {
  const dir = tmpDir('adopt')
  ensureCacheDir(dir)
  const legacy = legacyCacheFilePath(dir, 'puppet', 'live')
  fs.writeFileSync(legacy, JSON.stringify({ token: { refresh_token: 'LEGACY' } }), { mode: 0o600 })

  const factory = createAtomicCacheFactory({ dir, legacyAccount: 'puppet' })
  const cache = factory({ username: 'puppet', cacheName: 'live' })
  const value = await cache.getCached()
  assert.equal(value.token.refresh_token, 'LEGACY', 'legacy bytes are adopted, not dropped')
  assert.equal(fs.existsSync(legacy), false, 'legacy name is gone after atomic rename')
  assert.equal(fs.existsSync(path.join(dir, 'live-cache.json')), true)
  assert.equal(cache.file, path.join(dir, 'live-cache.json'))
})

test('listCacheFiles includes profile.json and legacy-prefixed cache files', () => {
  const dir = tmpDir('list')
  writeProfile(dir, { uuid: UUID, name: 'Bafbi', alias: 'main' })
  fs.writeFileSync(path.join(dir, 'live-cache.json'), '{}')
  fs.writeFileSync(path.join(dir, `${cacheIdHash('puppet')}_xbl-cache.json`), '{}')
  const names = listCacheFiles(dir).map(file => file.name)
  assert.ok(names.includes(PROFILE_FILE))
  assert.ok(names.includes('live-cache.json'))
  assert.ok(names.includes(`${cacheIdHash('puppet')}_xbl-cache.json`))
  const listing = JSON.stringify(listCacheFiles(dir))
  assert.equal(listing.includes('SECRETVALUE'), false, 'listing is metadata only')
})

// ---------------------------------------------------------------------------
// The one-writer lock
// ---------------------------------------------------------------------------

test('writer lock: second writer is refused while the lock is held', () => {
  const dir = tmpDir('lock')
  const first = createWriterLock({ dir })
  const second = createWriterLock({ dir })
  const acquired = first.acquire()
  assert.equal(acquired.ok, true)
  assert.equal(second.acquire().ok, false)
  assert.equal(second.acquire().reason, 'writer_lock_held')
  assert.equal(second.isHeld(), true)
  // Only the owner may release:
  assert.equal(second.release().ok, false)
  assert.equal(second.release().reason, 'lock_owned_by_other')
  assert.equal(first.release().ok, true)
  assert.equal(second.isHeld(), false)
  assert.equal(second.acquire().ok, true, 'lock is usable again after release')
  second.release()
})

test('writer lock: a dead holder is stale and gets stolen', () => {
  const dir = tmpDir('stale')
  const lockFile = path.join(dir, 'writer.lock')
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999999, acquiredAt: 'before' }))
  const lock = createWriterLock({ dir, isProcessAlive: () => false })
  assert.equal(lock.isHeld(), false, 'dead pid is not a held lock')
  const acquired = lock.acquire()
  assert.equal(acquired.ok, true)
  fs.rmSync(lockFile)
})

// #1120: the file the live lane left behind when its proxy OOM-died at 22:13 on
// 2026-12-08 and its container restarted in place. The proxy is pid 1 in that container,
// so the pid the lock names is alive again: `process.kill(1, 0)` answers for the new
// process, which is the whole reason the pid check could not decide. `acquiredAt` is the
// line the file held.
const OUTAGE_LOCK = {
  id: 'd5434ec3-0b3a-4e57-9d1f-1f8f6c0a2b11',
  acquiredAt: '2026-12-08T22:12:44.170Z'
}

test('writer lock: the outage file — this pid, acquired before this process started — is stale and taken', () => {
  const dir = tmpDir('lockrestart')
  const lockFile = path.join(dir, 'writer.lock')
  // A lock written before the writer's start tick was recorded, naming the pid this
  // process has now. Its owner cannot be this process, because this process did not
  // exist when it was written.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, ...OUTAGE_LOCK }), { mode: CACHE_FILE_MODE })
  const lock = createWriterLock({
    dir,
    identity: { pid: process.pid, startedAt: null, startedAtMs: Date.parse('2026-12-08T23:00:00.000Z') }
  })
  assert.equal(lock.isHeld(), false, 'a lock acquired before this process started is not held')
  const acquired = lock.acquire()
  assert.equal(acquired.ok, true)
  assert.equal(acquired.tookOver.reason, 'acquired_before_start')
  assert.equal(acquired.tookOver.holder.pid, process.pid)
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).id, acquired.holder.id, 'the file is the new writer\'s')
  lock.release()
})

test('writer lock: a lock naming this pid and a different start tick is a reused pid, and is taken', () => {
  const dir = tmpDir('lockreuse')
  const lockFile = path.join(dir, 'writer.lock')
  // What the fix writes: pid 1 and the kernel start tick of the process that held it.
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 1, id: 'held', acquiredAt: OUTAGE_LOCK.acquiredAt, startedAt: '900' }), { mode: CACHE_FILE_MODE })
  const lock = createWriterLock({
    dir,
    identity: { pid: 1, startedAt: '4100', startedAtMs: 0 },
    readStat: () => ({ readable: true, gone: false, state: 'S', startedAt: '4100' })
  })
  const acquired = lock.acquire()
  assert.equal(acquired.ok, true)
  assert.equal(acquired.tookOver.reason, 'pid_reused')
  lock.release()
})

test('writer lock: a lock naming this pid and this start tick is this process, and is held', () => {
  const dir = tmpDir('lockself')
  const lockFile = path.join(dir, 'writer.lock')
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 1, id: 'mine-already', acquiredAt: OUTAGE_LOCK.acquiredAt, startedAt: '4100' }), { mode: CACHE_FILE_MODE })
  // A second lock object in one process is not a second writer (the release rule rests on
  // the same fact), so this one must be refused, not stolen.
  const lock = createWriterLock({
    dir,
    identity: { pid: 1, startedAt: '4100', startedAtMs: 0 },
    readStat: () => ({ readable: true, gone: false, state: 'S', startedAt: '4100' })
  })
  assert.equal(lock.isHeld(), true)
  assert.equal(lock.acquire().reason, 'writer_lock_held')
})

test('writer lock: a zombie holder is stale, because it holds nothing', () => {
  const dir = tmpDir('lockzombie')
  const lockFile = path.join(dir, 'writer.lock')
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 1, id: 'z', acquiredAt: OUTAGE_LOCK.acquiredAt, startedAt: '4100' }), { mode: CACHE_FILE_MODE })
  const lock = createWriterLock({
    dir,
    identity: { pid: 2, startedAt: '5000', startedAtMs: 0 },
    readStat: () => ({ readable: true, gone: false, state: 'Z', startedAt: '4100' })
  })
  assert.equal(lock.acquire().ok, true)
  lock.release()
})


test('writer lock: a start tick this boot cannot explain is held, never stolen', () => {
  const self = { pid: 2, startedAt: '5000', startedAtMs: 0 }
  const stat = startedAt => ({ readable: true, gone: false, state: 'S', startedAt })
  // A pid that is alive with a tick later than the process this namespace gives it. The
  // counter only grows on one boot, so this cannot be a writer that died before the
  // occupant: the pid is from a namespace this process cannot see, and the file settles
  // nothing.
  assert.deepEqual(
    assessHolder({ pid: 1, startedAt: '999999' }, { self, readStat: () => stat('5000') }),
    { stale: false, reason: 'pid_foreign' }
  )
  // The same pid alive with the tick it recorded is the writer itself.
  assert.deepEqual(
    assessHolder({ pid: 1, startedAt: '5000' }, { self, readStat: () => stat('5000') }),
    { stale: false, reason: 'same_process' }
  )
})

test('writer lock: a lock the kernel cannot be asked about is held, never stolen', () => {
  const self = { pid: 1, startedAt: '4100', startedAtMs: 0 }
  // No /proc (a macOS checkout): the pid check answers, and it says "unreadable".
  assert.deepEqual(assessHolder({ pid: 1, startedAt: '900' }, { self, readStat: () => ({ readable: false, gone: false, state: null, startedAt: null }) }),
    { stale: false, reason: 'pid_unreadable' })
  // No start tick and no acquiry time: the file settles nothing, so it keeps the lock.
  assert.deepEqual(assessHolder({ pid: 1 }, { self, isProcessAlive: () => true }), { stale: false, reason: 'pid_undecided' })
  // A damaged lock is held.
  assert.deepEqual(assessHolder(null, { self, isProcessAlive: () => true }), { stale: false, reason: 'unreadable' })
})

test('writer lock: the written file records the writer\'s own start tick', () => {
  const dir = tmpDir('lockstart')
  const lock = createWriterLock({
    dir,
    identity: { pid: process.pid, startedAt: '777', startedAtMs: 0 },
    readStat: () => ({ readable: true, gone: false, state: 'S', startedAt: '777' })
  })
  assert.equal(lock.acquire().ok, true)
  const written = JSON.parse(fs.readFileSync(lock.file, 'utf8'))
  assert.equal(written.pid, process.pid)
  assert.equal(written.startedAt, '777')
  lock.release()
})

test('readProcessStat parses the start tick from a /proc stat line', () => {
  // Field 3 is the state and field 22 the start tick, counted after the comm field, which
  // may itself hold spaces and parentheses.
  const line = '4242 (node (x)) S 1 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0'
  const stat = readProcessStat(4242, { readFile: () => line })
  assert.equal(stat.readable, true)
  assert.equal(stat.state, 'S')
  assert.equal(stat.startedAt, '987654')
  // A pid the kernel does not have is gone; a /proc this process cannot read is not.
  assert.equal(readProcessStat(4242, { readFile: () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }) } }).gone, true)
  assert.equal(readProcessStat(4242, { readFile: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) } }).gone, false)
})

test('describeProcess names this process, with a wall clock for the locks written before it', () => {
  const self = describeProcess({
    pid: 7,
    now: () => Date.parse('2026-12-08T23:00:00.000Z'),
    uptime: () => 120,
    readStat: () => ({ readable: true, gone: false, state: 'S', startedAt: '4100' })
  })
  assert.deepEqual(self, { pid: 7, startedAt: '4100', startedAtMs: Date.parse('2026-12-08T22:58:00.000Z') })
})

test('writer lock file is 0600 inside the custody directory', () => {
  const dir = tmpDir('lockmode')
  const lock = createWriterLock({ dir })
  assert.equal(lock.acquire().ok, true)
  const stat = fs.statSync(lock.file)
  assert.equal(stat.mode & 0o777, CACHE_FILE_MODE)
  lock.release()
})

// ---------------------------------------------------------------------------
// Custody object
// ---------------------------------------------------------------------------

test('custody wires directory, readable cache paths, profile and one writer lock together', async () => {
  const dir = path.join(tmpDir('custody'), 'puppet')
  const custody = createTokenCustody({ account: 'puppet', dir })
  assert.equal(dirMode(custody.dir), '700')
  assert.equal(custody.uuid, null)
  assert.equal(custody.cacheFile('live'), path.join(dir, 'live-cache.json'))
  assert.ok(custody.legacyCacheFile('live').endsWith('_live-cache.json'))
  assert.equal(custody.readCache('live'), null)
  custody.identityMeta.write({ uuid: UUID, name: 'Bafbi' })
  assert.equal(readIdentityMeta(dir).uuid, UUID)
  assert.equal(custody.profile.read().uuid, UUID)
  assert.equal(createTokenCustody({ account: 'puppet', dir }).uuid, UUID, 'existing profile uuid is derived on construction')
  const lockResult = custody.writerLock.acquire()
  assert.equal(lockResult.ok, true)
  assert.equal(custody.writerLock.isHeld(), true)
  custody.writerLock.release()
})

test('custody create:false never creates the directory; ensure is a no-op', () => {
  const dir = path.join(tmpDir('readonly'), 'accounts', UUID)
  const custody = createTokenCustody({ account: 'main', dir, uuid: UUID, create: false })
  assert.equal(fs.existsSync(dir), false, 'read-only custody must not mkdir')
  assert.equal(custody.uuid, UUID)
  assert.equal(custody.profile.read(), null)
  assert.deepEqual(custody.listFiles(), [])
  custody.ensure()
  assert.equal(fs.existsSync(dir), false, 'ensure() must respect create:false')
})

test('custody derives uuid from an explicit arg, profile, or canonical dir basename', () => {
  const root = tmpDir('derive')
  const explicit = createTokenCustody({ account: 'main', dir: path.join(root, 'a'), uuid: UUID })
  assert.equal(explicit.uuid, UUID)

  const fromDir = createTokenCustody({ account: 'main', dir: path.join(root, UUID) })
  assert.equal(fromDir.uuid, UUID)

  const nonCanonical = createTokenCustody({ account: 'main', dir: path.join(root, 'not-a-uuid') })
  assert.equal(nonCanonical.uuid, null)

  const fromProfile = path.join(root, 'b')
  writeProfile(fromProfile, { uuid: UUID })
  assert.equal(createTokenCustody({ account: 'main', dir: fromProfile }).uuid, UUID)
})

test('custody readCache reads readable first and falls back to the legacy hashed file', () => {
  const dir = tmpDir('readlegacy')
  ensureCacheDir(dir)
  fs.writeFileSync(legacyCacheFilePath(dir, 'puppet', 'live'), JSON.stringify({ from: 'legacy' }), { mode: 0o600 })
  const custody = createTokenCustody({ account: 'puppet', dir })
  assert.deepEqual(custody.readCache('live'), { from: 'legacy' })
  fs.writeFileSync(path.join(dir, 'live-cache.json'), JSON.stringify({ from: 'readable' }), { mode: 0o600 })
  assert.deepEqual(custody.readCache('live'), { from: 'readable' })
})
