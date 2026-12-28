import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createMediaAcquisition, migrate } from '../source/media-acquisition.mjs';

const ids = [...'abcdef'].map(c => c.repeat(64));
const [a, b, c, d, list, empty] = ids;
const profile = 'youtube-mp4-720-v1';
const repId = id => createHash('sha256').update(JSON.stringify(['rec', 'representation', id, profile])).digest('hex');
const entry = (videoId, n) => ({ id: String(n).repeat(64), videoId });
const failure = (code, retryAt = null) => Object.assign(new Error('private sentinel'), { code, retryAt });

async function fixture(t, persistent = false) {
  const root = await mkdtemp(join(tmpdir(), 'rec-jobs-'));
  const workRoot = join(root, 'work');
  await mkdir(workRoot);
  const dbPath = persistent ? join(root, 'library.sqlite') : ':memory:';
  const db = new DatabaseSync(dbPath);
  t.after(async () => { db.close(); await rm(root, { force: true, recursive: true }); });
  let pending;
  const projected = [];
  const ctx = {
    db, now: () => f.now,
    atomic(fn) {
      assert.equal(pending, undefined, 'no nested transactions');
      db.exec('BEGIN');
      pending = [];
      try {
        const result = fn();
        db.exec('COMMIT');
        projected.push(...pending);
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally { pending = undefined; }
    },
    project(kind, id, value) { pending.push({ kind, id, value }); },
  };
  const f = {
    now: 1, workRoot, dbPath, projected, requests: [], block: null, members: [], copies: new Map(),
    sources: new Map([a, b, c, d].map(id => [id, { videoKey: id.slice(0, 11), availability: 'available' }])),
    atomic: ctx.atomic,
    accept(id = a, kind = 'video') { return ctx.atomic(() => f.worker.accept({ target: { kind, id } })).entries; },
    control(jobId, action) { return ctx.atomic(() => f.worker.control({ jobId, action })); },
    step(signal = new AbortController().signal) { return f.worker.step({ signal }); },
    acquire: finish,
    async publish({ videoId, commitJob }) {
      const rep = { id: repId(videoId), videoId, bytes: 3 };
      ctx.atomic(() => commitJob(rep));
      f.copies.set(videoId, rep);
      return rep;
    },
    open() {
      f.worker = createMediaAcquisition(ctx, {
        workRoot,
        catalog: { source: id => f.sources.get(id) ?? null, snapshot: id => id === list ? f.members : id === empty ? [] : null },
        provider: { status: async () => ({ block: f.block }), acquire(args) { f.requests.push(args.videoKey); return f.acquire(args); } },
        library: { find: id => f.copies.get(id) ?? null, publish: args => f.publish(args) },
      });
    },
  };
  ctx.atomic(() => migrate(db, 0));
  f.open();
  return f;
}

async function finish({ workDir, onStart, onProgress, onProcessing }) {
  onStart();
  onProgress({ transferredBytes: 3, totalBytes: 3, etaMs: 0 });
  onProcessing();
  const file = join(workDir, 'result.mp4');
  await writeFile(file, 'abc');
  return { file, durationMs: 1000 };
}

// @relation(RF-SWT-MEDIA-REC-011, RF-SWT-MEDIA-REC-017, RF-SWT-MEDIA-REC-020, scope=line, role=Test)
test('only an accepted snapshot authorizes work, coalescing live requests and retaining every occurrence', async t => {
  const f = await fixture(t);
  f.sources.get(b).availability = 'private';
  f.sources.get(c).availability = 'restricted';
  f.copies.set(b, { id: repId(b) });
  await f.worker.recover();
  await f.step();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.accept(empty, 'playlist'), []);
  assert.throws(() => f.accept(d, 'playlist'), { status: 404 });
  assert.throws(() => f.accept(empty), { status: 404 });
  f.members = [entry(a, 1), entry(a, 2), entry(b, 3), entry(c, 4), entry(null, 5)];
  const results = f.accept(list, 'playlist');
  assert.deepEqual(results.map(r => r.entryId), f.members.map(e => e.id));
  assert.deepEqual(results.map(r => r.outcome), ['queued', 'queued', 'ready', 'unavailable', 'unavailable']);
  assert.equal(results[0].jobId, results[1].jobId);
  assert.equal(results[0].jobId, f.accept()[0].jobId);
  assert.equal(results[2].representationId, repId(b));
  assert.deepEqual(f.worker.job(results[3].jobId).failure, { code: 'unavailable', retryAt: null });
  assert.equal(f.accept(c)[0].jobId, results[3].jobId);
  assert.equal(results[4].jobId, null);
  f.members.push(entry(d, 6));
  await f.step();
  await f.step();
  assert.deepEqual(f.requests, [f.sources.get(a).videoKey]);
  assert.equal(f.worker.job(results[0].jobId).state, 'completed');
  assert.equal(f.accept()[0].outcome, 'ready');
  f.copies.delete(a);
  assert.notEqual(f.accept()[0].jobId, results[0].jobId);
  assert.deepEqual(await readdir(f.workRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-015, RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('pause/resume fences a stale publication even before abort runs; retry waits for cancellation cleanup', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const { jobId } = f.accept()[0];
  const staged = Promise.withResolvers();
  const release = Promise.withResolvers();
  const publish = f.publish;
  f.publish = async args => { staged.resolve(); await release.promise; return publish(args); };
  const step = f.step();
  await staged.promise;
  assert.equal(f.worker.job(jobId).state, 'processing');
  assert.equal(f.worker.job(jobId).transferredBytes, 3);
  assert.equal(f.control(jobId, 'pause').job.state, 'paused');
  assert.equal(f.control(jobId, 'pause').changed, false);
  assert.equal(f.control(jobId, 'resume').job.state, 'queued');
  await f.step();
  assert.equal(f.requests.length, 1);
  release.resolve();
  await step;
  assert.equal(f.copies.has(a), false);
  assert.deepEqual(await readdir(f.workRoot), []);

  const processing = Promise.withResolvers();
  f.acquire = async args => {
    args.onStart();
    args.onProgress({ transferredBytes: 2, totalBytes: null, etaMs: null });
    args.onProcessing();
    const abort = new Promise((_, reject) => args.signal.addEventListener('abort', () => reject(args.signal.reason), { once: true }));
    processing.resolve();
    return abort;
  };
  const again = f.step();
  await processing.promise;
  assert.equal(f.worker.job(jobId).totalBytes, null);
  assert.equal(f.worker.job(jobId).etaMs, null);
  assert.equal(f.control(jobId, 'cancel').job.state, 'cancelled');
  assert.equal(f.accept()[0].jobId, jobId);
  assert.equal(f.control(jobId, 'retry').job.id, jobId);
  await again;
  assert.deepEqual(await readdir(f.workRoot), []);
  f.acquire = finish;
  await f.step();
  assert.equal(f.worker.job(jobId).state, 'completed');
  assert.throws(() => f.control(jobId, 'cancel'), { status: 409 });
});

// @relation(RF-SWT-MEDIA-REC-014, scope=line, role=Test)
test('restart recovery sweeps abandoned work, requeues interrupted state and preserves paused/cancelled jobs', async t => {
  const f = await fixture(t, true);
  const jobs = [a, b, c].map(id => f.accept(id)[0].jobId);
  f.control(jobs[1], 'pause');
  f.control(jobs[2], 'cancel');
  const workerUrl = new URL('../source/media-acquisition.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { createMediaAcquisition } from ${JSON.stringify(workerUrl)};
    const [dbPath, workRoot] = process.argv.slice(1);
    const db = new DatabaseSync(dbPath);
    const worker = createMediaAcquisition({
      db, now: () => 2, project() {},
      atomic(fn) {
        db.exec('BEGIN');
        try { const r = fn(); db.exec('COMMIT'); return r; }
        catch (err) { db.exec('ROLLBACK'); throw err; }
      },
    }, {
      workRoot, library: { find: () => null },
      catalog: { source: () => ({ videoKey: 'aaaaaaaaaaa', availability: 'available' }) },
      provider: {
        status: async () => ({ block: null }),
        async acquire({ workDir, onStart, onProgress, onProcessing }) {
          onStart();
          onProgress({ transferredBytes: 2, totalBytes: null, etaMs: null });
          onProcessing();
          await writeFile(join(workDir, 'partial'), 'ab');
          process.kill(process.pid, 'SIGKILL');
        },
      },
    });
    await worker.step({ signal: new AbortController().signal });
  `, f.dbPath, f.workRoot], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(f.worker.job(jobs[0]).state, 'processing');
  assert.equal(f.worker.job(jobs[0]).transferredBytes, 2);
  assert.deepEqual(await readdir(join(f.workRoot, jobs[0])), ['partial']);
  f.open();
  await f.worker.recover();
  assert.deepEqual(jobs.map(id => f.worker.job(id).state), ['queued', 'paused', 'cancelled']);
  assert.equal(f.worker.job(jobs[0]).transferredBytes, 0);
  assert.deepEqual(await readdir(f.workRoot), []);
  f.acquire = finish;
  await f.step();
  await f.step();
  assert.equal(f.requests.length, 1);
  assert.equal(f.control(jobs[1], 'resume').job.state, 'queued');
});

// @relation(RF-SWT-MEDIA-REC-019, RF-SWT-MEDIA-REC-021, scope=line, role=Test)
test('pre-start gates do not spend attempts; post-start failures need explicit retry and expose no diagnostics', async t => {
  const f = await fixture(t);
  const { jobId } = f.accept()[0];
  f.block = { code: 'auth_rejected', retryAt: null };
  await f.step();
  assert.deepEqual(f.worker.job(jobId).failure, f.block);
  const count = f.projected.length;
  await f.step();
  assert.equal(f.projected.length, count);
  f.block = { code: 'throttled', retryAt: 50 };
  await f.step();
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.worker.job(jobId).failure, f.block);
  f.now = 50;
  f.block = null;
  f.acquire = async () => { throw failure('auth_expired'); };
  await f.step();
  assert.equal(f.worker.job(jobId).state, 'queued');
  assert.deepEqual(f.worker.job(jobId).failure, { code: 'auth_expired', retryAt: null });
  f.acquire = async ({ onStart }) => { onStart(); throw failure('throttled', 90); };
  await f.step();
  assert.equal(f.worker.job(jobId).state, 'failed');
  assert.deepEqual(f.worker.job(jobId).failure, { code: 'throttled', retryAt: 90 });
  await f.step();
  assert.equal(f.requests.length, 2);
  f.now = 90;
  f.control(jobId, 'retry');
  f.acquire = async ({ onStart }) => { onStart(); throw failure('ENOSPC'); };
  await f.step();
  assert.deepEqual(f.worker.job(jobId).failure, { code: 'no_space', retryAt: null });
  assert.equal(f.accept()[0].jobId, jobId);
  assert(!JSON.stringify(f.projected).includes('private sentinel'));
  f.control(jobId, 'retry');
  f.acquire = finish;
  await f.step();
  assert.equal(f.worker.job(jobId).state, 'completed');
});

// @relation(RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('refuses a noncanonical result and cleans staging without publishing', async t => {
  const f = await fixture(t);
  const { jobId } = f.accept()[0];
  f.acquire = async args => ({ ...await finish(args), file: join(args.workDir, 'track.mp4') });
  await f.step();
  assert.equal(f.copies.size, 0);
  assert.deepEqual(f.worker.job(jobId).failure, { code: 'invalid_output', retryAt: null });
  assert.deepEqual(await readdir(f.workRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-015, scope=line, role=Test)
test('rolled-back pause does not abort work; shutdown resets only interrupted authorized work', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const { jobId } = f.accept()[0];
  const started = Promise.withResolvers();
  const controller = new AbortController();
  f.acquire = async args => {
    args.onStart();
    args.onProgress({ transferredBytes: 2, totalBytes: 5, etaMs: 1000 });
    const abort = new Promise((_, reject) => args.signal.addEventListener('abort', () => reject(args.signal.reason), { once: true }));
    started.resolve(args.signal);
    return abort;
  };
  const step = f.step(controller.signal);
  const childSignal = await started.promise;
  assert.throws(() => f.atomic(() => {
    assert.equal(f.worker.control({ jobId, action: 'pause' }).job.state, 'paused');
    throw new Error('receipt rollback');
  }), /receipt rollback/);
  await Promise.resolve();
  assert.equal(childSignal.aborted, false);
  assert.equal(f.worker.job(jobId).state, 'downloading');
  controller.abort();
  await step;
  assert.equal(f.worker.job(jobId).state, 'queued');
  assert.equal(f.worker.job(jobId).transferredBytes, 0);
  assert.deepEqual(await readdir(f.workRoot), []);
});
