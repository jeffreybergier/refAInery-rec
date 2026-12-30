import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rasterMime } from './youtube-provider/artwork.mjs';
import { ProviderError } from './youtube-provider/tools.mjs';

const minute = 60_000;
const delays = [5 * minute, 10 * minute, 15 * minute];
const imageErrors = new Set(['artwork_missing', 'invalid_output']);

// @relation(RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-025, scope=range_start, role=Implementation)
export async function cachedRaster(path, signal) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (!st.isFile()) throw new Error('Expected a regular artwork file');
    if (st.size <= 0 || st.size > 262144) return null;
    const bytes = Buffer.alloc(st.size);
    for (let n = 0; n < bytes.length;) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(bytes, n, bytes.length - n, n);
      if (!bytesRead) return null;
      n += bytesRead;
    }
    const mime = rasterMime(bytes);
    return mime ? { mime, bytes } : null;
  } finally { await fd.close(); }
}

// Only a regular file that failed validation (null) may be removed. Missing
// files (undefined) need no cleanup; I/O errors must not be treated as misses.
async function cached(path, signal) {
  try { return await cachedRaster(path, signal); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function store(root, path, bytes, signal) {
  const staged = join(root, `.pending-${randomBytes(16).toString('hex')}`);
  try {
    await writeFile(staged, bytes, { flag: 'wx', mode: 0o600, signal });
    signal?.throwIfAborted();
    try { await link(staged, path); }
    catch (error) { if (error.code !== 'EEXIST' || !await cached(path, signal)) throw error; }
  } finally { await unlink(staged).catch(() => {}); }
}

export function createArtwork({ db, atomic, now }, { catalog, provider, artworkRoot }) {
  const candidates = db.prepare(`SELECT artwork_id AS id FROM yt_videos WHERE artwork_id>?
    UNION ALL SELECT artwork_id FROM yt_playlists WHERE artwork_id>? ORDER BY id LIMIT 64`);
  const state = db.prepare('SELECT state FROM yt_artwork WHERE id=?');
  const publish = db.prepare(`INSERT INTO yt_artwork(id,state,retryAt) VALUES (?,'ready',NULL)
    ON CONFLICT(id) DO UPDATE SET state='ready', failures=0, retryAt=NULL, reason=NULL, failedAt=NULL`);
  const missing = db.prepare(`UPDATE yt_artwork SET state='pending', retryAt=0 WHERE id=? AND state='ready'`);
  // Separate indexed ranges let due retries run even during a large initial import.
  const due = db.prepare(`SELECT id, failures FROM yt_artwork a WHERE state='pending' AND retryAt BETWEEN ? AND ?
    AND (EXISTS (SELECT 1 FROM yt_videos WHERE artwork_id=a.id)
      OR EXISTS (SELECT 1 FROM yt_playlists WHERE artwork_id=a.id)) ORDER BY retryAt,id LIMIT 1`);
  const fail = db.prepare(`UPDATE yt_artwork SET state=?, failures=?, retryAt=?, reason=?, failedAt=? WHERE id=?`);
  let pausedUntil = 0, busy = false;

  // Before admitting clients, adopt legacy cache hits and retract unbacked IDs.
  // File I/O stays outside transactions. A crash after link but before commit
  // is recovered exactly like an existing cache hit.
  async function recover(signal) {
    let after = '';
    for (;;) {
      const batch = candidates.all(after, after);
      if (!batch.length) return;
      const changes = [];
      for (const { id } of batch) {
        signal?.throwIfAborted();
        const previous = state.get(id)?.state;
        if (previous === 'failed') continue;
        const valid = /^[0-9a-f]{64}$/.test(id) && !!await cached(join(artworkRoot, id), signal).catch(() => null);
        if (!previous || valid !== (previous === 'ready')) changes.push({ id, valid });
      }
      if (changes.length) atomic(() => {
        for (const { id, valid } of changes) {
          (valid ? publish : missing).run(id);
          catalog.projectArtwork(id);
        }
      });
      after = batch.at(-1).id;
    }
  }

  async function step({ signal } = {}) {
    if (busy || signal?.aborted || now() < pausedUntil) return;
    const job = due.get(1, now()) ?? due.get(0, 0);
    if (!job) return;
    const { id, failures } = job;
    const path = join(artworkRoot, id);
    busy = true;
    try {
      const existing = await cached(path, signal);
      if (!existing) {
        if (existing === null) await unlink(path); // invalid, not a cache hit
        signal?.throwIfAborted();
        const target = catalog.artworkTarget(id);
        if (!target) return;
        const { mime, bytes } = await provider.artwork({ ...target, signal });
        signal?.throwIfAborted();
        if (!catalog.artworkTarget(id)) return;
        if (!mime || rasterMime(bytes) !== mime) throw new ProviderError('invalid_output');
        await store(artworkRoot, path, bytes, signal);
      }
      signal?.throwIfAborted();
      if (catalog.artworkTarget(id)) atomic(() => {
        publish.run(id);
        catalog.projectArtwork(id);
      });
    } catch (error) {
      if (signal?.aborted || error.name === 'AbortError' || !catalog.artworkTarget(id)) return;
      const at = now();
      if (error instanceof ProviderError && imageErrors.has(error.code)) {
        const delay = delays[failures];
        fail.run(delay ? 'pending' : 'failed', failures + 1, delay ? at + delay : null, error.code, at, id);
      } else {
        // Pause the lane so a shared outage doesn't sweep the queue. Rotate
        // this candidate behind other work in case the block is ID-specific.
        pausedUntil = Math.max(at + minute, Number.isSafeInteger(error.retryAt) ? error.retryAt : 0);
        const reason = error instanceof ProviderError ? error.code : 'local_error';
        fail.run('pending', failures, Math.max(pausedUntil, at + 5 * minute), reason, at, id);
      }
    } finally { busy = false; }
  }
  return { recover, step };
}
// @relation(RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-025, scope=range_end)
