import { catalogRecords, migrateRecords } from './youtube-catalog/records.mjs';

const MINUTE = 60_000;
const CADENCE = 240 * MINUTE;
const RETRY_DELAYS = [5 * MINUTE, 10 * MINUTE, 15 * MINUTE];
const MAX_ATTEMPTS = 1 + RETRY_DELAYS.length;
const AUTH = new Set(['auth_missing', 'auth_invalid', 'auth_expired', 'auth_rejected']);
const FAILURE_CODES = new Set([...AUTH, 'throttled', 'dependency_missing', 'transient', 'network',
  'incomplete', 'pagination', 'unavailable', 'no_compatible_source', 'processing', 'invalid_output', 'no_space', 'interrupted']);
const failureOf = (error) => ({ code: FAILURE_CODES.has(error?.code) ? error.code : 'transient',
  retryAt: Number.isSafeInteger(error?.retryAt) && error.retryAt >= 0 ? error.retryAt : null });
const interrupted = { code: 'interrupted', retryAt: null };
const gateFailure = ({ code }) => AUTH.has(code) || code === 'throttled';

export function migrate(db, fromVersion) {
  if (fromVersion !== 0 && fromVersion !== 1) throw new Error('Unsupported YouTube catalog schema version');
  // Additive to V1: existing private artwork IDs are the stable retry keys.
  db.exec(`CREATE TABLE IF NOT EXISTS yt_artwork (
    id TEXT PRIMARY KEY CHECK (length(id)=64 AND id NOT GLOB '*[^0-9a-f]*'),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','failed')),
    failures INTEGER NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 4),
    retryAt INTEGER DEFAULT 0, reason TEXT, failedAt INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS yt_artwork_due ON yt_artwork(retryAt, id) WHERE state='pending'`);
  if (fromVersion === 1) return;
  db.exec(`CREATE TABLE yt_sync (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    cadence INTEGER NOT NULL CHECK (cadence = ${CADENCE}), nextSlot INTEGER NOT NULL,
    regularAt INTEGER, manualAt INTEGER,
    attempts INTEGER NOT NULL CHECK (attempts BETWEEN 0 AND ${MAX_ATTEMPTS}),
    retryAt INTEGER, notBefore INTEGER,
    inFlight INTEGER NOT NULL CHECK (inFlight IN (0, 1)),
    lastAttemptAt INTEGER, lastSuccessAt INTEGER, lastFailure TEXT, block TEXT
  ) STRICT`);
  migrateRecords(db);
}

// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
function advanceSlots(sync, now) {
  if (now < sync.nextSlot) return;
  if (!sync.inFlight && sync.retryAt === null) sync.regularAt ??= sync.nextSlot;
  sync.nextSlot += (Math.floor((now - sync.nextSlot) / sync.cadence) + 1) * sync.cadence;
}

function dueAt(sync) {
  return sync.retryAt ?? Math.min(sync.regularAt ?? Infinity, sync.manualAt ?? Infinity, sync.nextSlot);
}

function publicSync(sync) {
  const block = JSON.parse(sync.block);
  const failure = JSON.parse(sync.lastFailure);
  let state = 'idle';
  if (sync.inFlight) state = 'refreshing';
  else if (block) state = 'blocked';
  else if (failure) state = 'incomplete';
  else if (sync.lastSuccessAt !== null) state = 'current';
  const untimedBlock = block && (AUTH.has(block.code) || block.retryAt === null);
  return { state, retryPending: !sync.inFlight && sync.retryAt !== null, lastAttemptAt: sync.lastAttemptAt,
    lastSuccessAt: sync.lastSuccessAt, lastFailure: failure,
    nextEligibleAt: sync.inFlight || untimedBlock ? null : Math.max(dueAt(sync), sync.notBefore ?? 0) };
}
// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-028, scope=range_end)

// @relation(RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
function observeBlock(sync, block) {
  sync.block = block ? JSON.stringify(block) : null;
  if (block) {
    sync.lastFailure = sync.block;
    if (block.retryAt !== null) sync.notBefore = Math.max(sync.notBefore ?? 0, block.retryAt);
  }
}

function finishFailure(sync, failure, now) {
  advanceSlots(sync, now);
  sync.inFlight = 0;
  sync.lastFailure = JSON.stringify(failure);
  if (gateFailure(failure)) observeBlock(sync, failure);
  if (AUTH.has(failure.code)) {
    // Credentials end this series rather than triggering a timed retry. The
    // replacement may start fresh; it cannot cancel a provider-directed wait.
    sync.attempts = 0;
    sync.retryAt = null;
    sync.manualAt = now;
    return;
  }
  const delay = RETRY_DELAYS[sync.attempts - 1];
  // Chain scheduled starts, not completion times: +5, +15, +30 from admission.
  // An older worker may have cleared retryAt before being interrupted.
  const scheduled = sync.retryAt ?? sync.lastAttemptAt;
  sync.retryAt = delay === undefined ? null : Math.max(scheduled + delay, failure.retryAt ?? 0);
  if (failure.retryAt !== null) sync.notBefore = Math.max(sync.notBefore ?? 0, failure.retryAt);
}
// @relation(RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_end)

// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
export function createYouTubeCatalog(ctx, { provider }) {
  const { db, atomic, now, project } = ctx;
  const records = catalogRecords(ctx);
  const read = db.prepare('SELECT * FROM yt_sync WHERE singleton = 1');
  const init = db.prepare('INSERT INTO yt_sync (singleton, cadence, nextSlot, attempts, inFlight) VALUES (1, ?, ?, 0, 0)');
  const fields = ['nextSlot', 'regularAt', 'manualAt', 'attempts', 'retryAt', 'notBefore', 'inFlight',
    'lastAttemptAt', 'lastSuccessAt', 'lastFailure', 'block'];
  const write = db.prepare(`UPDATE yt_sync SET ${fields.map((key) => `${key} = ?`).join(', ')} WHERE singleton = 1`);
  let stepping = false;

  // Caller owns the transaction (including the command receipt when applicable).
  function change(mutate) {
    const previous = read.get();
    const sync = { ...previous };
    mutate(sync);
    if (fields.some((key) => sync[key] !== previous[key])) write.run(...fields.map((key) => sync[key]));
    const value = publicSync(sync);
    if (JSON.stringify(value) !== JSON.stringify(publicSync(previous))) project('youtube-sync', 'youtube', value);
    return sync;
  }

  function recover() {
    atomic(() => {
      records.backfillThumbnails();
      const at = now();
      if (!read.get()) {
        init.run(CADENCE, at);
        project('youtube-sync', 'youtube', publicSync(read.get()));
      } else change((sync) => {
        if (sync.inFlight) finishFailure(sync, interrupted, at);
        else advanceSlots(sync, at);
      });
    });
  }

  function requestRefresh() {
    const sync = change((state) => {
      const at = now();
      advanceSlots(state, at);
      if (!state.inFlight && state.attempts === 0 && state.regularAt === null) state.manualAt ??= at;
    });
    return { sync: publicSync(sync) };
  }

  async function refresh(signal) {
    let admitted = false;
    let candidate;
    let block;
    try {
      const status = await provider.status();
      block = status.block ? failureOf(status.block) : null;
      if (block?.code === 'throttled' && block.retryAt !== null && block.retryAt <= now()) block = null;
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') return;
      block = failureOf(error);
    }
    if (signal?.aborted) return;
    const sync = atomic(() => change((state) => {
      advanceSlots(state, now());
      observeBlock(state, block);
    }));
    if (block || now() < Math.max(dueAt(sync), sync.notBefore ?? 0)) return;

    try {
      const result = await provider.discover({ signal, onStart() {
        signal?.throwIfAborted();
        atomic(() => change((state) => {
          const at = now();
          advanceSlots(state, at);
          state.attempts = state.retryAt === null ? 1 : state.attempts + 1;
          // Keep the retry deadline durable until settlement, including across a
          // crash. A provider-imposed wait moves it; ordinary polling lag does not.
          if (state.retryAt !== null) state.retryAt = Math.max(state.retryAt, state.notBefore ?? 0);
          state.inFlight = 1;
          state.lastAttemptAt = at;
          state.manualAt = state.regularAt = null;
        }));
        admitted = true;
      } });
      signal?.throwIfAborted();
      if (!admitted) throw new Error('Discovery did not report admission');
      candidate = records.prepare(result);
    } catch (error) {
      const aborted = signal?.aborted || error?.name === 'AbortError';
      if (!admitted && aborted) return;
      const failure = aborted ? interrupted : failureOf(error);
      atomic(() => change((state) => {
        const at = now();
        if (admitted) finishFailure(state, failure, at);
        else if (gateFailure(failure)) observeBlock(state, failure);
        else {
          // No network attempt was spent. Do not spin on a broken admission
          // path (e.g. missing extractor); try again at the regular boundary.
          advanceSlots(state, at);
          state.lastFailure = JSON.stringify(failure);
          state.attempts = 0;
          state.manualAt = state.regularAt = state.retryAt = null;
          state.notBefore = Math.max(state.nextSlot, state.notBefore ?? 0, failure.retryAt ?? 0);
        }
      }));
      return;
    }

    try {
      atomic(() => change((state) => {
        records.commit(candidate);
        const at = now();
        advanceSlots(state, at);
        state.lastSuccessAt = at;
        state.attempts = state.inFlight = 0;
        state.lastFailure = state.block = state.notBefore = state.retryAt = null;
      }));
    } catch (error) {
      // A failed SQLite/projection transaction leaves the prior snapshot
      // intact. Treat the admitted attempt as spent even though it did not publish.
      atomic(() => change((state) => finishFailure(state, { code: 'incomplete', retryAt: null }, now())));
      throw error;
    }
  }

  return {
    recover, requestRefresh,
    status: () => publicSync(read.get()),
    async step({ signal } = {}) {
      if (stepping || signal?.aborted || read.get().inFlight) return;
      stepping = true;
      try { await refresh(signal); } finally { stepping = false; }
    },
    video: records.video, source: records.source, snapshot: records.snapshot, artworkTarget: records.artworkTarget,
    projectArtwork: records.projectArtwork, artworkReady: records.artworkReady,
  };
}
// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_end)
