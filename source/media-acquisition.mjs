import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const idPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^[A-Za-z0-9_-]{11}$/;
const live = new Set(['queued', 'downloading', 'processing', 'paused']);
const liveSQL = "state IN ('queued', 'downloading', 'processing', 'paused')";
const gates = new Set(['auth_missing', 'auth_invalid', 'auth_expired', 'auth_rejected', 'throttled']);
const failureCodes = new Set([...gates, 'dependency_missing', 'transient', 'network', 'incomplete',
  'pagination', 'unavailable', 'no_compatible_source', 'processing', 'invalid_output', 'no_space', 'interrupted']);
const reset = { transferredBytes: 0, totalBytes: null, etaMs: null, failureCode: null, retryAt: null };
const ms = value => Number.isSafeInteger(value) && value >= 0;
const validId = value => typeof value === 'string' && idPattern.test(value);
const eligible = source => source && typeof source.videoKey === 'string' && keyPattern.test(source.videoKey) &&
  (source.availability === 'available' || source.availability === 'unknown');
const representationId = videoId => createHash('sha256')
  .update(JSON.stringify(['rec', 'representation', videoId, 'youtube-mp4-720-v1'])).digest('hex');
const error = (status, code) => Object.assign(new Error(code), { status, code });
const stopped = () => new DOMException('Acquisition stopped', 'AbortError');
const failure = ({ code, retryAt = null }) => Object.assign(new Error('Acquisition failed'), { code, retryAt });

function jobValue({ id, videoId, representationId, state, transferredBytes, totalBytes, etaMs, failureCode, retryAt, updatedAt }) {
  return { id, videoId, representationId, state, transferredBytes, totalBytes, etaMs,
    failure: failureCode === null ? null : { code: failureCode, retryAt }, updatedAt };
}

// @relation(RF-SW-MEDIA-REC-019, scope=range_start, role=Implementation)
function failureFields(err) {
  const code = err?.code;
  return { failureCode: code === 'ENOSPC' || code === 'EDQUOT' ? 'no_space' :
    failureCodes.has(code) ? code : 'transient', retryAt: failureCodes.has(code) && ms(err.retryAt) ? err.retryAt : null };
}
// @relation(RF-SW-MEDIA-REC-019, scope=range_end)

export function migrate(db, fromVersion) {
  if (fromVersion === 1) return;
  if (fromVersion !== 0) throw new Error('Unsupported acquisition schema');
  db.exec(`
    CREATE TABLE media_jobs (
      id TEXT PRIMARY KEY, videoId TEXT NOT NULL, representationId TEXT NOT NULL,
      state TEXT NOT NULL, transferredBytes INTEGER NOT NULL DEFAULT 0,
      totalBytes INTEGER, etaMs INTEGER, failureCode TEXT, retryAt INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, fence INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX media_jobs_live ON media_jobs (videoId, representationId) WHERE ${liveSQL};
    CREATE INDEX media_jobs_slot ON media_jobs (videoId, representationId);
    CREATE INDEX media_jobs_queue ON media_jobs (state);
  `);
}

export function createMediaAcquisition({ db, atomic, now, project }, { provider, catalog, library, workRoot }) {
  const byId = db.prepare('SELECT * FROM media_jobs WHERE id = ?');
  const liveJob = db.prepare(`SELECT * FROM media_jobs WHERE videoId = ? AND representationId = ? AND ${liveSQL}`);
  const latestJob = db.prepare('SELECT * FROM media_jobs WHERE videoId = ? AND representationId = ? ORDER BY rowid DESC LIMIT 1');
  const nextJob = db.prepare("SELECT * FROM media_jobs WHERE state = 'queued' ORDER BY rowid LIMIT 1");
  const insertJob = db.prepare(`INSERT INTO media_jobs
    (id, videoId, representationId, state, failureCode, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const updateJob = db.prepare(`UPDATE media_jobs SET state = ?, transferredBytes = ?, totalBytes = ?, etaMs = ?,
    failureCode = ?, retryAt = ?, fence = ?, updatedAt = ? WHERE id = ?`);
  let active = null;
  let recovering = false;

  function emit(row) {
    const value = jobValue(row);
    project('job', row.id, value);
    return value;
  }

  function update(row, changes) {
    const next = { ...row, ...changes, updatedAt: now() };
    updateJob.run(next.state, next.transferredBytes, next.totalBytes, next.etaMs,
      next.failureCode, next.retryAt, next.fence, next.updatedAt, next.id);
    return emit(next);
  }

  function job(jobId) {
    if (!validId(jobId)) throw error(400, 'invalid_request');
    const row = byId.get(jobId);
    return row ? jobValue(row) : null;
  }

  // @relation(RF-SW-MEDIA-REC-011, scope=range_start, role=Implementation)
  // @relation(RF-SW-MEDIA-REC-017, scope=range_start, role=Implementation)
  // @relation(RF-SW-MEDIA-REC-020, scope=range_start, role=Implementation)
  function acceptEntry(entryId, videoId) {
    const result = { entryId, videoId, outcome: 'unavailable', jobId: null, representationId: null };
    if (videoId === null) return result;
    const repId = representationId(videoId);
    result.representationId = repId;
    const copy = library.find(videoId);
    if (copy) return { ...result, outcome: 'ready', representationId: copy.id };
    const existing = liveJob.get(videoId, repId);
    if (existing) return { ...result, outcome: 'queued', jobId: existing.id };
    const previous = latestJob.get(videoId, repId);
    if (previous && previous.state !== 'completed') return { ...result, jobId: previous.id };
    const available = eligible(catalog.source(videoId));
    const id = randomBytes(32).toString('hex');
    const at = now();
    insertJob.run(id, videoId, repId, available ? 'queued' : 'failed', available ? null : 'unavailable', at, at);
    emit(byId.get(id));
    return { ...result, outcome: available ? 'queued' : 'unavailable', jobId: id };
  }

  function accept({ target }) {
    if (!target || !validId(target.id) || !['video', 'playlist'].includes(target.kind)) throw error(400, 'invalid_request');
    if (target.kind === 'video') {
      if (!catalog.source(target.id) && !library.find(target.id)) throw error(404, 'not_found');
      return { entries: [acceptEntry(null, target.id)] };
    }
    const entries = catalog.snapshot(target.id);
    if (!entries) throw error(404, 'not_found');
    return { entries: entries.map(({ id, videoId }) => acceptEntry(id, videoId)) };
  }
  // @relation(RF-SW-MEDIA-REC-020, scope=range_end)
  // @relation(RF-SW-MEDIA-REC-017, scope=range_end)
  // @relation(RF-SW-MEDIA-REC-011, scope=range_end)

  // @relation(RF-SW-MEDIA-REC-015, scope=range_start, role=Implementation)
  function control({ jobId, action }) {
    if (!validId(jobId) || !['pause', 'resume', 'cancel', 'retry'].includes(action)) throw error(400, 'invalid_request');
    const row = byId.get(jobId);
    if (!row) throw error(404, 'not_found');
    const { state } = row;
    const unchanged = (value = row) => ({ job: jobValue(value), changed: false });
    let next;
    if (action === 'pause' && live.has(state)) {
      if (state === 'paused') return unchanged();
      next = 'paused';
    } else if (action === 'cancel' && (live.has(state) || state === 'cancelled')) {
      if (state === 'cancelled') return unchanged();
      next = 'cancelled';
    } else if (action === 'resume' && (state === 'paused' || state === 'queued')) {
      if (state === 'queued') return unchanged();
      next = 'queued';
    } else if (action === 'retry' && (state === 'failed' || state === 'cancelled' || state === 'queued')) {
      const existing = liveJob.get(row.videoId, row.representationId);
      if (existing) return unchanged(existing);
      if (!library.find(row.videoId)) next = 'queued';
    }
    if (!next) throw error(409, 'invalid_state');
    const value = update(row, { ...(next === 'queued' ? reset : { etaMs: null, failureCode: null, retryAt: null }),
      state: next, fence: row.fence + 1 });
    const attempt = active;
    if ((next === 'paused' || next === 'cancelled') && attempt?.id === jobId) {
      // The caller commits the control and receipt after returning. Do not abort
      // on rollback; the fence also detects a same-turn pause followed by resume.
      queueMicrotask(() => {
        if (active === attempt && byId.get(jobId)?.fence !== attempt.fence) attempt.controller.abort(stopped());
      });
    }
    return { job: value, changed: true };
  }
  // @relation(RF-SW-MEDIA-REC-015, scope=range_end)

  // @relation(RF-SW-MEDIA-REC-016, scope=range_start, role=Implementation)
  // @relation(RF-SW-MEDIA-REC-014, scope=range_start, role=Implementation)
  async function recover() {
    if (active || recovering) throw error(409, 'invalid_state');
    recovering = true;
    try {
      for (const name of await readdir(workRoot)) {
        if (validId(name)) await rm(join(workRoot, name), { recursive: true, force: true });
      }
      atomic(() => {
        const interrupted = db.prepare("SELECT * FROM media_jobs WHERE state IN ('downloading', 'processing')").all();
        for (const row of interrupted) update(row, { ...reset, state: 'queued', fence: row.fence + 1 });
      });
    } finally { recovering = false; }
  }
  // @relation(RF-SW-MEDIA-REC-014, scope=range_end)

  // @relation(RF-SW-MEDIA-REC-021, scope=range_start, role=Implementation)
  async function step({ signal }) {
    if (active || recovering || signal?.aborted) return;
    const row = nextJob.get();
    if (!row || (row.failureCode === 'throttled' && row.retryAt > now())) return;
    const controller = new AbortController();
    const attempt = { id: row.id, fence: row.fence, controller,
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal };
    active = attempt;
    try { await acquire(row, attempt); }
    finally { active = null; }
  }

  async function acquire(row, attempt) {
    const { id, fence, signal } = attempt;
    const workDir = join(workRoot, id);
    const clean = () => rm(workDir, { recursive: true, force: true });
    let touched = false;
    let started = false;
    const current = () => {
      const value = byId.get(id);
      return value?.fence === fence ? value : null;
    };
    const requireState = expected => {
      signal.throwIfAborted();
      const value = current();
      if (value?.state !== expected) throw stopped();
      return value;
    };

    try {
      const copy = library.find(row.videoId);
      if (copy) {
        atomic(() => update(requireState('queued'), { ...reset, state: 'completed' }));
        return;
      }
      const source = catalog.source(row.videoId);
      if (!eligible(source)) throw failure({ code: 'unavailable' });
      const { block } = await provider.status();
      requireState('queued');
      if (block) throw failure(block);
      touched = true;
      await clean();
      requireState('queued');
      await mkdir(workDir, { mode: 0o700 });
      requireState('queued');
      const { file, durationMs } = (await provider.acquire({
        videoKey: source.videoKey, workDir, signal,
        onStart() {
          atomic(() => update(requireState('queued'), { ...reset, state: 'downloading' }));
          started = true;
        },
        onProgress({ transferredBytes, totalBytes, etaMs }) {
          const value = current();
          if (signal.aborted || value?.state !== 'downloading' || !ms(transferredBytes)) return;
          const progress = { transferredBytes, totalBytes: ms(totalBytes) && totalBytes >= transferredBytes ? totalBytes : null,
            etaMs: ms(etaMs) ? etaMs : null };
          if (Object.keys(progress).some(key => progress[key] !== value[key])) atomic(() => update(value, progress));
        },
        onProcessing() {
          const value = current();
          if (!signal.aborted && value?.state === 'downloading') atomic(() => update(value, { state: 'processing', etaMs: null }));
        },
      })) ?? {};
      signal.throwIfAborted();
      const value = current();
      if (!value) throw stopped();
      if (value.state !== 'processing' || file !== join(workDir, 'result.mp4') || !ms(durationMs) || durationMs === 0) {
        throw failure({ code: 'invalid_output' });
      }
      await library.publish({ videoId: row.videoId, file, durationMs,
        commitJob() { update(requireState('processing'), { state: 'completed', etaMs: null }); },
      });
    } catch (err) {
      const value = current();
      if (!value || !['queued', 'downloading', 'processing'].includes(value.state)) return;
      if (signal.aborted) {
        if (started) atomic(() => update(value, { ...reset, state: 'queued' }));
        return;
      }
      const fields = failureFields(err);
      const state = !started && gates.has(fields.failureCode) ? 'queued' : 'failed';
      if (state !== value.state || fields.failureCode !== value.failureCode || fields.retryAt !== value.retryAt) {
        atomic(() => update(value, { ...fields, state, etaMs: null }));
      }
    } finally {
      if (touched) await clean();
    }
  }
  // @relation(RF-SW-MEDIA-REC-021, scope=range_end)
  // @relation(RF-SW-MEDIA-REC-016, scope=range_end)

  return { recover, accept, control, step, job };
}
