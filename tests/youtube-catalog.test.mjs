import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createYouTubeCatalog, migrate } from '../source/youtube-catalog.mjs';

const minute = 60_000;
const noon = 720;
const time = (minutes) => minutes * minute;
const A = 'Synthetic_A';
const B = 'Synthetic_B';
const id = (...parts) => createHash('sha256').update(JSON.stringify(['youtube', ...parts])).digest('hex');
const playlistId = (key = 'playlist:fixture') => id('playlist', key);
const videoId = (key = A) => id('video', key);
const list = (entries, fields = {}) => ({ key: 'playlist:fixture', title: 'Fixture', artworkKey: null, entries, ...fields });
const entry = (videoKey = A, fields = {}) => ({ videoKey, occurrenceKey: 'p:1', title: null, channel: null,
  durationMs: null, artworkKey: null, publishedAt: null, availability: 'available', ...fields });
const failure = (code, minutes = null) => ({ code, retryAt: minutes === null ? null : time(minutes) });
const reject = (code, minutes) => Object.assign(new Error('private diagnostic sentinel'), failure(code, minutes));

function fixture(t, { durable = false } = {}) {
  const root = durable ? mkdtempSync(join(tmpdir(), 'rec-catalog-')) : null;
  const filename = root ? join(root, 'catalog.sqlite') : ':memory:';
  let db;
  let atomic;
  let worker;
  let clock = time(noon);
  let staged;
  const attempts = [];
  const changes = [];
  const faults = { project: null };
  const provider = {
    block: null,
    async status() { return { block: this.block }; },
    result: async () => ({ playlists: [] }),
    async discover({ onStart, signal }) {
      if (this.block) throw reject(this.block.code, this.block.retryAt === null ? null : this.block.retryAt / minute);
      onStart();
      attempts.push(clock / minute);
      return this.result(signal);
    },
    acquire() { assert.fail('catalog requested media'); },
    artwork() { assert.fail('catalog requested artwork bytes'); },
  };
  const open = (version) => {
    db = new DatabaseSync(filename);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    atomic = (fn) => {
      db.exec('BEGIN IMMEDIATE');
      staged = [];
      try {
        const result = fn();
        db.exec('COMMIT');
        changes.push(...staged);
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally { staged = undefined; }
    };
    atomic(() => migrate(db, version));
    worker = createYouTubeCatalog({ db, atomic, now: () => clock, project(kind, key, value) {
      assert.ok(staged, 'projection must run in the transaction');
      faults.project?.(kind, key, value);
      staged.push({ kind, key, value });
    } }, { provider });
    worker.recover();
  };
  open(0);
  t.after(() => { db.close(); if (root) rmSync(root, { recursive: true, force: true }); });
  return {
    provider, attempts, changes, faults, get worker() { return worker; },
    request: () => atomic(() => worker.requestRefresh()).sync,
    advance(minutes) { clock += time(minutes); },
    step: async (at, signal) => { clock = time(at); await worker.step({ signal }); },
    result: (...playlists) => { provider.result = async () => ({ playlists }); },
    restart(at) { assert.ok(root); db.close(); clock = time(at); open(1); },
    crash(at) {
      assert.ok(root);
      const moduleURL = new URL('../source/youtube-catalog.mjs', import.meta.url).href;
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import { DatabaseSync } from 'node:sqlite';
        import { createYouTubeCatalog } from ${JSON.stringify(moduleURL)};
        const db = new DatabaseSync(process.argv[1]);
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
        const atomic = (fn) => {
          db.exec('BEGIN IMMEDIATE');
          try { const result = fn(); db.exec('COMMIT'); return result; }
          catch (error) { db.exec('ROLLBACK'); throw error; }
        };
        const provider = {
          async status() { return { block: null }; },
          async discover({ onStart }) { onStart(); process.kill(process.pid, 'SIGKILL'); }
        };
        const worker = createYouTubeCatalog({ db, atomic, now: () => ${time(at)}, project() {} }, { provider });
        worker.recover();
        await worker.step({});
      `, filename], { encoding: 'utf8', timeout: 5000 });
      assert.equal(child.signal, 'SIGKILL', child.stderr);
    },
  };
}

// @relation(RF-SWT-MEDIA-REC-004, scope=line, role=Test)
test('first boot, manual refresh, fixed slots and overdue restart run metadata only', async (t) => {
  const f = fixture(t, { durable: true });
  assert.deepEqual(f.worker.status(), { state: 'idle', retryPending: false, lastAttemptAt: null,
    lastSuccessAt: null, lastFailure: null, nextEligibleAt: time(noon) });
  await f.step(noon);
  await f.step(780);
  f.result(list([]));
  assert.equal(f.request().nextEligibleAt, time(780));
  assert.deepEqual(f.attempts, [720]);
  f.restart(780);
  await f.step(780);
  assert.deepEqual(f.worker.snapshot(playlistId()), []);
  await f.step(959);
  await f.step(960);
  await f.step(1200);
  f.restart(1960); // slots at 1440, 1680 and 1920 elapsed
  await f.step(1960);
  await f.step(1960);
  assert.equal(f.worker.status().nextEligibleAt, time(2160));
  assert.deepEqual(f.attempts, [720, 780, 960, 1200, 1960]);
  assert.equal(f.changes.filter((c) => c.kind === 'playlist').length, 1);
});

// @relation(RF-SWT-MEDIA-REC-003, RF-SWT-MEDIA-REC-005, RF-SWT-MEDIA-REC-008, scope=line, role=Test)
test('canonical collection kinds, A/B/A, placeholders and fixed snapshots survive reorder and removal', async (t) => {
  const f = fixture(t);
  const firstA = entry();
  const secondA = entry(A, { occurrenceKey: 'p:4' });
  const b = entry(B, { occurrenceKey: 'p:2' });
  const placeholder = entry(null, { occurrenceKey: 'p:3', availability: 'restricted' });
  f.result(list([firstA, b, placeholder, secondA], { artworkKey: 'list-v1' }),
    list([firstA], { key: 'liked-videos' }), list([], { key: 'watch-later' }));
  await f.step(noon);
  const original = f.worker.snapshot(playlistId());
  assert.deepEqual(original.map(({ ordinal, videoId, availability }) => [ordinal, videoId, availability]), [
    [0, videoId(), 'available'], [1, videoId(B), 'available'], [2, null, 'restricted'], [3, videoId(), 'available'],
  ]);
  assert.equal(original[0].id, id('entry', playlistId(), 'p:1'));
  assert.notEqual(original[0].id, original[3].id);
  assert.deepEqual(f.worker.snapshot(playlistId('watch-later')), []);
  assert.equal(f.worker.snapshot(playlistId('liked-videos'))[0].videoId, videoId());
  assert.deepEqual(f.changes.filter((c) => c.kind === 'playlist').map((c) => c.value.kind), ['playlist', 'liked', 'watch-later']);
  const art = id('artwork', 'playlist', playlistId(), 'list-v1');
  assert.deepEqual(f.worker.artworkTarget(art), { kind: 'playlist', key: 'list-v1' });
  f.result(list([secondA, { ...b, availability: 'private' }, firstA], { title: 'Renamed' }));
  f.request();
  await f.step(721);
  assert.deepEqual(f.worker.snapshot(playlistId()).map((x) => x.id), [original[3].id, original[1].id, original[0].id]);
  assert.deepEqual(original.map((x) => x.ordinal), [0, 1, 2, 3]);
  assert.equal(f.worker.source(videoId(B)).availability, 'private');
  assert.equal(f.worker.snapshot(playlistId('liked-videos')), null);
  assert.equal(f.worker.artworkTarget(art), null);
  assert.ok(f.changes.some((c) => c.kind === 'entry' && c.key === original[2].id && c.value === null));
  assert.ok(f.changes.some((c) => c.kind === 'playlist' && c.key === playlistId('liked-videos') && c.value === null));
  f.result();
  f.request();
  await f.step(722);
  assert.equal(f.worker.snapshot(playlistId()), null);
  assert.deepEqual(f.worker.source(videoId(B)), { videoKey: B, availability: 'private' });
  assert.equal(f.worker.video(videoId()).id, videoId());
});

// @relation(RF-SWT-MEDIA-REC-006, scope=line, role=Test)
test('new flat-list videos have stable, scoped thumbnail targets without fetching bytes', async (t) => {
  const f = fixture(t);
  const first = entry(A, { availability: 'unknown' });
  const second = entry(B, { occurrenceKey: 'p:2' });
  f.result(list([first, second, entry(A, { occurrenceKey: 'p:3' })]));
  await f.step(720);
  const a = f.worker.video(videoId(A)).artworkId;
  const b = f.worker.video(videoId(B)).artworkId;
  assert.ok(a && b && a !== b);
  assert.deepEqual(f.worker.artworkTarget(a), { kind: 'video', key: 'thumbnail:mq:v1', videoKey: A });
  assert.deepEqual(f.worker.artworkTarget(b), { kind: 'video', key: 'thumbnail:mq:v1', videoKey: B });
  assert.ok(!JSON.stringify(f.changes).includes(A));
  f.result(list([entry(B, { availability: 'restricted' }), entry(A, { occurrenceKey: 'p:2', title: 'New title' })]));
  f.request();
  await f.step(721);
  assert.equal(f.worker.video(videoId(A)).artworkId, a);
  assert.equal(f.worker.video(videoId(B)).artworkId, null);
  assert.equal(f.worker.artworkTarget(b), null);
});

// @relation(RF-SWT-MEDIA-REC-006, scope=line, role=Test)
test('sparse video fields preserve known facts and scoped, revocable artwork', async (t) => {
  const f = fixture(t);
  const title = '🎞'.repeat(300);
  f.result(list([entry(A, { title, channel: 'Fixture\u0000 Channel', durationMs: 42,
    publishedAt: '2024-02-29', artworkKey: 'version-1' }),
  entry(B, { occurrenceKey: 'p:2', artworkKey: 'https://fixture.invalid/private?secret=sentinel', publishedAt: '2025-02-29' })]));
  await f.step(720);
  const art = id('artwork', 'video', videoId(), 'version-1');
  assert.deepEqual(f.worker.video(videoId()), { id: videoId(), title: '🎞'.repeat(256), channel: 'Fixture Channel',
    durationMs: 42, publishedAt: '2024-02-29', artworkId: art, availability: 'available' });
  assert.equal(f.worker.video(videoId(B)).artworkId, null);
  assert.equal(f.worker.video(videoId(B)).publishedAt, null);
  assert.ok(!JSON.stringify(f.changes).includes('sentinel'));
  assert.deepEqual(f.worker.artworkTarget(art), { kind: 'video', key: 'version-1' });
  f.result(list([entry(A, { availability: 'unknown' })]));
  f.request();
  await f.step(721);
  assert.equal(f.worker.video(videoId()).artworkId, art);
  assert.equal(f.worker.video(videoId()).publishedAt, '2024-02-29');
  assert.equal(f.worker.video(videoId()).availability, 'available');
  f.result(list([entry(A, { availability: 'deleted' })]));
  f.request();
  await f.step(722);
  assert.equal(f.worker.artworkTarget(art), null);
  assert.equal(f.worker.video(videoId()).artworkId, null);
});

// @relation(RF-SWT-MEDIA-REC-007, scope=line, role=Test)
test('failed and malformed discovery never publish candidate membership, but confirmed empty does', async (t) => {
  const f = fixture(t);
  f.result(list([entry()]));
  await f.step(720);
  const saved = f.worker.snapshot(playlistId());
  const prior = f.changes.length;
  f.provider.result = async () => { throw reject('pagination'); };
  f.request();
  await f.step(721);
  assert.deepEqual(f.worker.status().lastFailure, failure('pagination'));
  f.result(list([entry(), entry(B)])); // duplicate occurrence key is not a complete snapshot
  await f.step(726);
  assert.deepEqual(f.worker.status().lastFailure, failure('incomplete'));
  assert.deepEqual(f.worker.snapshot(playlistId()), saved);
  assert.ok(f.changes.slice(prior).every((c) => c.kind === 'youtube-sync'));
  f.result(list([]));
  await f.step(736);
  assert.deepEqual(f.worker.snapshot(playlistId()), []);
  assert.ok(f.changes.some((c) => c.key === saved[0].id && c.value === null));
  assert.equal(f.worker.status().state, 'current');
});

// @relation(RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('slow failures and late polling do not shift the initial +5/+15/+30 deadlines', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.result = async () => { f.advance(2); throw reject('pagination'); };
  await f.step(720);
  assert.equal(f.worker.status().nextEligibleAt, time(725));
  f.restart(724);
  await f.step(726);
  assert.equal(f.request().nextEligibleAt, time(735));
  await f.step(734);
  await f.step(735);
  assert.equal(f.worker.status().nextEligibleAt, time(750));
  f.restart(749);
  await f.step(749);
  await f.step(750);
  assert.deepEqual(f.attempts, [720, 726, 735, 750]);
  assert.equal(f.worker.status().nextEligibleAt, time(960));
});

// @relation(RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('an overrun makes the missed retry eligible without moving later deadlines', async (t) => {
  const f = fixture(t);
  f.provider.result = async () => { f.advance(6); throw reject('network'); };
  await f.step(720);
  await f.step(726);
  assert.deepEqual(f.attempts, [720, 726]);
  assert.equal(f.worker.status().nextEligibleAt, time(735));
});

// @relation(RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('one persisted 5/10/15-minute budget survives manual requests and exhaustion', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.result = async () => { throw reject('network'); };
  await f.step(720);
  assert.equal(f.worker.status().nextEligibleAt, time(725));
  f.restart(722);
  assert.equal(f.request().retryPending, true);
  assert.equal(f.request().nextEligibleAt, time(725));
  for (const at of [724, 725, 734, 735, 749, 750]) await f.step(at);
  assert.equal(f.worker.status().retryPending, false);
  assert.equal(f.worker.status().nextEligibleAt, time(960));
  f.restart(751);
  f.request();
  f.request();
  await f.step(959);
  f.result();
  await f.step(960);
  assert.deepEqual(f.attempts, [720, 725, 735, 750, 960]);
  assert.equal(f.worker.status().lastFailure, null);
});

// @relation(RF-SWT-MEDIA-REC-004, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('manual and scheduled steps join one in-flight attempt; success cancels retries', async (t) => {
  const f = fixture(t);
  f.provider.result = async () => { throw reject('transient'); };
  await f.step(720);
  await f.step(725);
  const admitted = Promise.withResolvers();
  const result = Promise.withResolvers();
  f.provider.result = () => { admitted.resolve(); return result.promise; };
  const active = f.step(735);
  await admitted.promise;
  assert.equal(f.request().state, 'refreshing');
  assert.equal(f.request().state, 'refreshing');
  await f.step(735);
  result.resolve({ playlists: [] });
  await active;
  await f.step(750);
  assert.deepEqual(f.attempts, [720, 725, 735]);
  assert.equal(f.worker.status().nextEligibleAt, time(960));
});

// @relation(RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('long provider throttle extends retry wait and consumes a regular slot inside the series', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.result = async () => {
    f.provider.block = failure('throttled', 970);
    throw reject('throttled', 970);
  };
  await f.step(720);
  f.restart(725);
  await f.step(960);
  f.request();
  assert.equal(f.worker.status().nextEligibleAt, time(970));
  f.provider.block = null;
  f.provider.result = async () => { throw reject('network'); };
  for (const at of [969, 970, 979, 980, 994, 995, 996]) await f.step(at);
  assert.deepEqual(f.attempts, [720, 970, 980, 995]);
  assert.equal(f.worker.status().nextEligibleAt, time(1200));
});

// @relation(RF-SWT-MEDIA-REC-024, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('pre-admission gate spends no attempts and coalesces regular work until credentials and throttle permit', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.block = failure('auth_missing');
  await f.step(720);
  assert.equal(f.request().nextEligibleAt, null);
  f.restart(960);
  await f.step(960);
  assert.equal(f.worker.status().lastAttemptAt, null);
  assert.equal(f.worker.status().state, 'blocked');
  f.provider.block = failure('throttled', 1250); // replacement, but provider-wide throttle remains
  await f.step(1200);
  assert.equal(f.worker.status().nextEligibleAt, time(1250));
  f.provider.block = null;
  f.provider.result = async () => { throw reject('network'); };
  for (const at of [1249, 1250, 1255, 1265, 1280, 1281]) await f.step(at);
  assert.deepEqual(f.attempts, [1250, 1255, 1265, 1280]);
  assert.equal(f.worker.status().nextEligibleAt, time(1440));
});

// @relation(RF-SWT-MEDIA-REC-024, scope=line, role=Test)
test('rejected credentials suspend catalog work across restart and are rechecked without losing membership', async (t) => {
  const f = fixture(t, { durable: true });
  f.result(list([entry()]));
  await f.step(720);
  f.provider.result = async () => {
    f.provider.block = failure('auth_rejected');
    throw reject('auth_rejected');
  };
  f.request();
  await f.step(721);
  assert.deepEqual(f.worker.status().lastFailure, failure('auth_rejected'));
  f.restart(725);
  f.request();
  await f.step(960);
  assert.equal(f.worker.status().nextEligibleAt, null);
  assert.equal(f.worker.snapshot(playlistId()).length, 1);
  assert.deepEqual(f.attempts, [720, 721]);
  f.provider.block = null;
  f.result(list([]));
  await f.step(961);
  assert.deepEqual(f.attempts, [720, 721, 961]);
  assert.deepEqual(f.worker.snapshot(playlistId()), []);
  assert.ok(!JSON.stringify(f.changes).includes('diagnostic sentinel'));
});

// @relation(RF-SWT-MEDIA-REC-007, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('reopening after admission spends the interrupted retry; abort after admission spends the next one', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.result = async () => { throw reject('network'); };
  await f.step(720);
  f.crash(725);
  assert.equal(f.worker.status().state, 'refreshing');
  assert.equal(f.worker.status().lastAttemptAt, time(725));
  f.restart(727);
  assert.deepEqual(f.worker.status().lastFailure, failure('interrupted'));
  assert.equal(f.worker.status().nextEligibleAt, time(735));
  const controller = new AbortController();
  f.provider.result = async (signal) => { controller.abort(); signal.throwIfAborted(); };
  await f.step(734);
  await f.step(735, controller.signal);
  assert.deepEqual(f.worker.status().lastFailure, failure('interrupted'));
  assert.equal(f.worker.status().nextEligibleAt, time(750));
  f.provider.result = async () => { throw reject('network'); };
  await f.step(750);
  assert.equal(f.worker.status().retryPending, false);
  assert.equal(f.worker.status().nextEligibleAt, time(960));
  assert.deepEqual(f.attempts, [720, 735, 750]);
});

// @relation(RF-SWT-MEDIA-REC-004, scope=line, role=Test)
test('manual intent arriving during an idle credential poll is not lost', async (t) => {
  const f = fixture(t);
  await f.step(720);
  const gate = Promise.withResolvers();
  f.provider.status = () => gate.promise;
  const active = f.step(800);
  assert.equal(f.request().nextEligibleAt, time(800));
  gate.resolve({ block: null });
  await active;
  assert.deepEqual(f.attempts, [720, 800]);
  assert.equal(f.worker.status().nextEligibleAt, time(960));
});

// @relation(RF-SWT-MEDIA-REC-007, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('projection failure rolls back membership, tombstones and success together', async (t) => {
  const f = fixture(t);
  f.result(list([entry()]));
  await f.step(720);
  const saved = f.worker.snapshot(playlistId());
  const prior = f.changes.length;
  f.result(list([entry(B, { occurrenceKey: 'p:new' })]));
  f.request();
  f.faults.project = (kind) => { if (kind === 'video') throw new Error('projection write failed'); };
  await assert.rejects(f.step(721), /projection write failed/);
  assert.deepEqual(f.worker.snapshot(playlistId()), saved);
  assert.equal(f.worker.video(videoId(B)), null);
  assert.equal(f.worker.status().lastSuccessAt, time(720));
  assert.equal(f.worker.status().nextEligibleAt, time(726));
  assert.ok(f.changes.slice(prior).every((c) => c.kind === 'youtube-sync'));
});

// @relation(RF-SWT-MEDIA-REC-024, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('throttle at admission keeps the unspent retry and coalesces the slot it crosses', async (t) => {
  const f = fixture(t, { durable: true });
  f.provider.result = async () => { throw reject('network'); };
  await f.step(720);
  const discover = f.provider.discover;
  f.provider.discover = async () => { throw reject('throttled', 970); };
  await f.step(725);
  assert.equal(f.worker.status().lastAttemptAt, time(720));
  assert.equal(f.worker.status().nextEligibleAt, time(970));
  f.restart(960);
  f.provider.discover = discover;
  for (const at of [960, 969, 970, 980, 995, 996]) await f.step(at);
  assert.deepEqual(f.attempts, [720, 970, 980, 995]);
  assert.equal(f.worker.status().nextEligibleAt, time(1200));
});
