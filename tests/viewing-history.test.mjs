import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createViewingHistory, migrate } from '../source/viewing-history.mjs';

const videoId = 'a'.repeat(64);
const stale = { status: 409, code: 'stale_view' };

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let projections = [];
  let pending;
  let durationMs = null;
  let now = 100;
  const ctx = {
    db, now: () => now++,
    atomic(fn) {
      assert.equal(pending, undefined, 'no nested transactions');
      db.exec('BEGIN');
      pending = [];
      try {
        const result = fn();
        db.exec('COMMIT');
        projections.push(...pending);
        return result;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      } finally { pending = undefined; }
    },
    project(kind, id, value) { pending.push({ kind, id, value }); },
  };
  ctx.atomic(() => migrate(db, 0));
  const open = () => createViewingHistory(ctx, { videoInfo: id => id === videoId ? { durationMs } : null });
  let worker = open();
  return {
    atomic: ctx.atomic, get worker() { return worker; }, reopen() { worker = open(); },
    setDuration: ms => { durationMs = ms; },
    take() { const result = projections; projections = []; return result; },
    apply: args => ctx.atomic(() => worker.apply({ videoId, ...args })),
  };
}

// @relation(RF-SWT-MEDIA-REC-026, scope=line, role=Test)
test('uses exact eight-minute and strict percentage boundaries, including safe-integer extremes', t => {
  const f = fixture(t);
  const cases = [
    [479000, 120000, null], [480000, 120000, null], [481000, 120000, 120000],
    ...[59, 60, 61, 539, 540, 541].map(s => [600000, s * 1000, s === 61 || s === 539 ? s * 1000 : null]),
    [9007199254740991, 8106479329266891, 8106479329266891],
  ];
  for (const [durationMs, positionMs, bookmarkMs] of cases) {
    const baseVersion = f.worker.state(videoId).version;
    assert.deepEqual(f.apply({ event: 'start', playId: randomUUID(), baseVersion, generation: 0,
      positionMs, durationMs }), { viewing: { videoId, version: baseVersion + 1, viewed: true,
      completed: false, bookmarkMs }, generation: 0 });
  }
});

// @relation(RF-SWT-MEDIA-REC-026, scope=line, role=Test)
test('unknown duration preserves a bookmark; read masks it and reconcile repairs it exactly once', t => {
  const f = fixture(t);
  const playId = randomUUID();
  f.apply({ event: 'start', playId, baseVersion: 0, generation: 0, positionMs: 200000, durationMs: 600000 });
  assert.equal(f.apply({ event: 'progress', playId, baseVersion: 1, generation: 0, positionMs: 0,
    durationMs: null }).viewing.bookmarkMs, 200000);
  f.reopen();
  f.take();
  f.setDuration(480000);
  assert.deepEqual(f.worker.state(videoId), { videoId, version: 2, viewed: true, completed: false, bookmarkMs: null });
  assert.deepEqual(f.take(), []);
  f.worker.reconcileDuration(videoId);
  f.worker.reconcileDuration(videoId);
  assert.deepEqual(f.take(), [{ kind: 'viewing', id: videoId,
    value: { videoId, version: 3, viewed: true, completed: false, bookmarkMs: null } }]);
  const progress = { event: 'progress', playId, generation: 0, positionMs: 480001, durationMs: null };
  assert.throws(() => f.apply({ ...progress, baseVersion: 2 }), stale);
  assert.throws(() => f.apply({ ...progress, baseVersion: 3 }), { status: 400 });
  assert.deepEqual(f.take(), []);
});

// @relation(RF-SWT-MEDIA-REC-026, scope=line, role=Test)
test('later rewind and completion win over delayed and duplicated reports', t => {
  const f = fixture(t);
  const playId = randomUUID();
  const report = { playId, durationMs: 600000, generation: 0 };
  f.setDuration(470000); // The report has the verified local-file duration.
  assert.equal(f.apply({ ...report, event: 'start', baseVersion: 0, positionMs: 500000 }).viewing.bookmarkMs, 500000);
  f.setDuration(600000);
  assert.equal(f.apply({ ...report, event: 'progress', baseVersion: 1, positionMs: 100000 }).viewing.bookmarkMs, 100000);
  f.take();
  assert.throws(() => f.apply({ ...report, event: 'progress', baseVersion: 1, positionMs: 300000 }), stale);
  assert.equal(f.worker.state(videoId).bookmarkMs, 100000);
  assert.deepEqual(f.take(), []);
  assert.deepEqual(f.apply({ ...report, event: 'complete', baseVersion: 2, positionMs: 600000 }).viewing,
    { videoId, version: 3, viewed: true, completed: true, bookmarkMs: null });
  assert.throws(() => f.apply({ ...report, event: 'complete', baseVersion: 2, positionMs: 600000 }), stale);
});

// @relation(RF-SWT-MEDIA-REC-027, scope=line, role=Test)
test('only actual starts create history; guarded completion and forget/clear cannot resurrect it', t => {
  const f = fixture(t);
  assert.deepEqual(f.worker.state(videoId), { videoId, version: 0, viewed: false, completed: false, bookmarkMs: null });
  assert.deepEqual(f.take(), [{ kind: 'history-generation', id: 'history', value: { generation: 0 } }]);
  const playId = randomUUID();
  const id = createHash('sha256').update(JSON.stringify(['rec', 'history', playId])).digest('hex');
  const short = { playId, generation: 0, positionMs: 0, durationMs: 120000 };
  f.apply({ ...short, baseVersion: 0, event: 'start' });
  assert.deepEqual(f.take().find(p => p.kind === 'history').value, { id, videoId, startedAt: 100, completedAt: null });
  assert.throws(() => f.apply({ ...short, baseVersion: 1, event: 'start' }), stale);
  assert.throws(() => f.apply({ ...short, baseVersion: 1, event: 'complete', playId: randomUUID() }), stale);
  assert.equal(f.apply({ ...short, baseVersion: 1, event: 'complete', positionMs: 120000 }).viewing.completed, true);
  assert.deepEqual(f.take().find(p => p.kind === 'history').value, { id, videoId, startedAt: 100, completedAt: 101 });
  assert.throws(() => f.apply({ ...short, baseVersion: 2, event: 'progress' }), stale);
  const next = { ...short, playId: randomUUID(), baseVersion: 2, event: 'start' };
  assert.equal(f.apply(next).viewing.completed, false);
  assert.deepEqual(f.atomic(() => f.worker.removeHistory({ id, generation: 0 })), { generation: 1 });
  assert.throws(() => f.atomic(() => f.worker.removeHistory({ id, generation: 1 })), { status: 404 });
  assert.throws(() => f.apply({ ...next, baseVersion: 3, event: 'progress' }), stale);
  assert.equal(f.apply({ ...next, baseVersion: 3, event: 'progress', generation: 1 }).viewing.version, 4);
  f.take();
  assert.deepEqual(f.atomic(() => f.worker.clearHistory({ generation: 1 })), { generation: 2 });
  assert.equal(f.take().filter(p => p.kind === 'history' && p.value === null).length, 1);
  f.reopen();
  assert.throws(() => f.apply(next), stale);
  assert.throws(() => f.apply({ ...next, baseVersion: 4, generation: 2 }), stale);
  assert.throws(() => f.apply({ ...next, baseVersion: 4, event: 'complete', generation: 1 }), stale);
  assert.equal(f.apply({ ...next, baseVersion: 4, event: 'complete', generation: 2 }).viewing.completed, true);
  assert.equal(f.take().some(p => p.kind === 'history'), false);
  assert.throws(() => f.atomic(() => f.worker.clearHistory({ generation: 1 })), stale);
  assert.deepEqual(f.atomic(() => f.worker.clearHistory({ generation: 2 })), { generation: 3 });
  assert.deepEqual(f.take(), [{ kind: 'history-generation', id: 'history', value: { generation: 3 } }]);
  assert.equal(f.worker.state(videoId).viewed, true);
});
