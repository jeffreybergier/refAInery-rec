import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { acquireMedia } from './youtube-provider/acquisition.mjs';
import { artworkURL, fetchRaster } from './youtube-provider/artwork.mjs';
import { discoverLists, VIDEO_ID } from './youtube-provider/catalog.mjs';
import { openPrivateDir, purgeOperations, readCredential } from './youtube-provider/credentials.mjs';
import { abortError, checkAbort, commands, ProviderError, systemRun } from './youtube-provider/tools.mjs';

export { ProviderError };

// @relation(RF-SW-MEDIA-REC-021, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
export function migrate(db, fromVersion) {
  if (fromVersion === 1) return;
  if (fromVersion !== 0) throw new Error('Unsupported YouTube provider schema');
  db.exec(`
    CREATE TABLE yt_provider_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      rejected_digest TEXT,
      rejection TEXT CHECK (rejection IN ('auth_rejected', 'auth_expired')),
      throttle_until INTEGER NOT NULL DEFAULT 0 CHECK (throttle_until >= 0),
      CHECK ((rejected_digest IS NULL) = (rejection IS NULL))
    ) STRICT;
    INSERT INTO yt_provider_state (singleton) VALUES (1);
  `);
}

// Owners share this scheduler for the lifetime of the REC SQLite handle.
// Integration holds the process-lifetime state-root lock across REC processes.
const slots = new WeakMap();
function scheduler(db) {
  if (slots.has(db)) return slots.get(db);
  const waiting = new Map();
  let active = false;
  const remove = (task) => {
    if (waiting.get(task.lane) !== task) return false;
    waiting.delete(task.lane);
    task.signal?.removeEventListener('abort', task.cancel);
    return true;
  };
  function release() {
    active = false;
    const next = waiting.get('discovery') ?? waiting.values().next().value;
    if (next) void launch(next);
  }
  async function launch(task) {
    remove(task);
    active = true;
    try {
      const error = await task.entry;
      checkAbort(task.signal);
      if (error) throw error;
      task.resolve(await task.run());
    } catch (e) { task.reject(e); }
    finally { release(); }
  }
  const slot = {
    async recover(fn) {
      if (active) throw new ProviderError('transient');
      active = true;
      try { await fn(); } finally { release(); }
    },
    submit(lane, signal, check, run) {
      checkAbort(signal);
      if (waiting.has(lane)) throw new ProviderError('transient');
      return new Promise((resolve, reject) => {
        const task = { lane, signal, resolve, reject, run };
        task.cancel = () => { if (remove(task)) reject(abortError()); };
        task.entry = check().then(() => null, error => { if (remove(task)) reject(error); return error; });
        if (!active) void launch(task);
        else {
          waiting.set(lane, task);
          signal?.addEventListener('abort', task.cancel, { once: true });
          if (signal?.aborted) task.cancel();
        }
      });
    },
  };
  slots.set(db, slot);
  return slot;
}

export function createYouTubeProvider({ db, atomic, now }, { cookieFile, tempRoot, run = systemRun }) {
  if (!isAbsolute(cookieFile) || !isAbsolute(tempRoot)) throw new Error('Expected absolute YouTube provider paths');
  const slot = scheduler(db);
  const state = () => db.prepare('SELECT * FROM yt_provider_state WHERE singleton = 1').get();
  async function gate() {
    const credential = await readCredential(cookieFile, now());
    const row = state();
    if (row.throttle_until > now()) throw new ProviderError('throttled', { retryAt: row.throttle_until });
    if (credential.digest === row.rejected_digest) throw new ProviderError(row.rejection);
    return credential;
  }
  function record(error, credential) {
    if (error.code === 'throttled') {
      atomic(() => db.prepare('UPDATE yt_provider_state SET throttle_until = MAX(throttle_until, ?) WHERE singleton = 1').run(error.retryAt));
    } else if (['auth_rejected', 'auth_expired'].includes(error.code)) {
      atomic(() => db.prepare('UPDATE yt_provider_state SET rejected_digest = ?, rejection = ? WHERE singleton = 1')
        .run(credential.digest, error.code));
    }
  }
  async function operation(lane, signal, callback, stage = true) {
    return slot.submit(lane, signal, gate, async () => {
      checkAbort(signal);
      const credential = await gate();
      checkAbort(signal);
      const limit = AbortSignal.timeout(lane === 'acquisition' ? 3_600_000 : 900_000);
      const deadline = signal ? AbortSignal.any([limit, signal]) : limit;
      let cwd, result;
      try {
        if (stage) {
          const dir = await openPrivateDir(tempRoot);
          try { cwd = await mkdtemp(join(tempRoot, 'yt-op-')); }
          finally { await dir.close(); }
          await writeFile(join(cwd, 'cookies.txt'), credential.bytes, { mode: 0o600, flag: 'wx' });
        }
        checkAbort(deadline);
        result = await callback(cwd, credential, deadline, error => record(error, credential));
      } catch (e) {
        if (e instanceof StartFailure) throw e.original;
        if (lane === 'artwork' && e instanceof ProviderError) record(e, credential);
        checkAbort(signal);
        if (limit.aborted) throw new ProviderError('network');
        if (e instanceof ProviderError) throw e;
        throw new ProviderError(['ENOSPC', 'EDQUOT'].includes(e?.code) ? 'no_space' : 'transient');
      } finally {
        if (cwd) {
          try { await rm(cwd, { recursive: true, force: true }); }
          catch { throw new ProviderError('transient'); }
        }
      }
      if (deadline.aborted) {
        if (lane === 'acquisition') await rm(result.file, { force: true }).catch(() => {});
        checkAbort(signal);
        throw new ProviderError('network');
      }
      return result;
    });
  }
  // @relation(RF-SW-MEDIA-REC-021, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_end)

  // @relation(RF-SW-MEDIA-REC-010, RF-SW-MEDIA-REC-023, scope=range_start, role=Implementation)
  return {
    async recover() {
      try { await slot.recover(() => purgeOperations(tempRoot)); }
      catch { throw new ProviderError('transient'); }
    },
    async status() {
      try { await gate(); return { block: null }; }
      catch (e) {
        if (!(e instanceof ProviderError)) throw new ProviderError('transient');
        return { block: { code: e.code, retryAt: e.retryAt } };
      }
    },
    async discover({ signal, onStart } = {}) {
      return operation('discovery', signal, async (cwd, credential, deadline, onBlocked) => {
        const tools = commands(run, cwd, now, { onBlocked });
        await tools.ready('yt-dlp', deadline);
        return discoverLists(tools, { signal: deadline, onStart: start(onStart), credentialValues: credential.values,
          privatePaths: [cwd, cookieFile, tempRoot] });
      });
    },
    async acquire({ videoKey, workDir, signal, onStart, onProgress, onProcessing }) {
      checkAbort(signal);
      if (typeof videoKey !== 'string' || !VIDEO_ID.test(videoKey)) throw new ProviderError('unavailable');
      if (typeof workDir !== 'string' || !isAbsolute(workDir)) throw new ProviderError('invalid_output');
      return operation('acquisition', signal, async (cwd, _credential, deadline, onBlocked) => {
        const tools = commands(run, cwd, now, { onBlocked });
        await tools.ready('yt-dlp', deadline);
        return acquireMedia(tools, cwd, { videoKey, workDir, signal: deadline, onStart: start(onStart), onProgress, onProcessing });
      });
    },
    async artwork({ kind, key, videoKey, signal }) {
      checkAbort(signal);
      const url = artworkURL(kind, key, videoKey);
      return operation('artwork', signal, (_cwd, _credential, deadline) => fetchRaster(url, deadline, { now }), false);
    },
  };
  // @relation(RF-SW-MEDIA-REC-010, RF-SW-MEDIA-REC-023, scope=range_end)
}

class StartFailure {
  constructor(original) { this.original = original; }
}
const start = callback => callback && (() => {
  try { callback(); } catch (e) { throw new StartFailure(e); }
});
