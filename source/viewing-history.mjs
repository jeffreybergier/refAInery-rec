import { createHash } from 'node:crypto';

const idPattern = /^[a-f0-9]{64}$/;
const playPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ms = value => Number.isSafeInteger(value) && value >= 0;
const positiveMs = value => ms(value) && value > 0;
const historyId = playId => createHash('sha256').update(JSON.stringify(['rec', 'history', playId])).digest('hex');
const error = (status, code) => Object.assign(new Error(code), { status, code });
const stale = () => error(409, 'stale_view');
const invalid = () => error(400, 'invalid_request');
const missing = () => error(404, 'not_found');

export function bookmarkEligible(position, duration) {
  if (!positiveMs(position) || !positiveMs(duration) || duration <= 480000) return false;
  // Compare rational bounds without rounding, including at MAX_SAFE_INTEGER.
  const tenths = BigInt(position) * 10n;
  const length = BigInt(duration);
  return length < tenths && tenths < 9n * length;
}

export function migrate(db, fromVersion) {
  if (fromVersion === 1) return;
  if (fromVersion !== 0) throw new Error('Unsupported viewing schema');
  db.exec(`
    CREATE TABLE viewing_generation (
      id INTEGER PRIMARY KEY CHECK (id = 1), generation INTEGER NOT NULL
    );
    CREATE TABLE viewing_state (
      videoId TEXT PRIMARY KEY, version INTEGER NOT NULL, playId TEXT NOT NULL,
      viewed INTEGER NOT NULL, completed INTEGER NOT NULL, bookmarkMs INTEGER
    );
    CREATE TABLE viewing_sessions (
      playId TEXT PRIMARY KEY, videoId TEXT NOT NULL, generation INTEGER NOT NULL,
      completed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE viewing_history (
      id TEXT PRIMARY KEY, videoId TEXT NOT NULL, startedAt INTEGER NOT NULL, completedAt INTEGER
    );
  `);
}

function viewingValue(videoId, row) {
  return { videoId, version: row?.version ?? 0, viewed: Boolean(row?.viewed),
    completed: Boolean(row?.completed), bookmarkMs: row?.bookmarkMs ?? null };
}

export function createViewingHistory({ db, atomic, now, project }, { videoInfo }) {
  const selectGeneration = db.prepare('SELECT generation FROM viewing_generation WHERE id = 1');
  atomic(() => {
    const inserted = db.prepare('INSERT OR IGNORE INTO viewing_generation VALUES (1, 0)').run();
    if (inserted.changes) project('history-generation', 'history', { generation: 0 });
  });
  const selectState = db.prepare('SELECT * FROM viewing_state WHERE videoId = ?');
  const selectSession = db.prepare('SELECT * FROM viewing_sessions WHERE playId = ?');
  const selectHistory = db.prepare('SELECT * FROM viewing_history WHERE id = ?');

  function infoFor(videoId) {
    if (typeof videoId !== 'string' || !idPattern.test(videoId)) throw invalid();
    const info = videoInfo(videoId);
    if (!info) throw missing();
    return info;
  }

  function checkGeneration(provided) {
    if (!ms(provided)) throw invalid();
    if (selectGeneration.get().generation !== provided) throw stale();
  }

  // @relation(RF-SW-MEDIA-REC-026, RF-SW-MEDIA-REC-027, scope=range_start, role=Implementation)
  function state(videoId) {
    const { durationMs } = infoFor(videoId);
    const viewing = viewingValue(videoId, selectState.get(videoId));
    if (positiveMs(durationMs) && !bookmarkEligible(viewing.bookmarkMs, durationMs)) viewing.bookmarkMs = null;
    return viewing;
  }

  function reconcileDuration(videoId) {
    atomic(() => {
      const duration = videoInfo(videoId)?.durationMs;
      const row = selectState.get(videoId);
      if (!positiveMs(duration) || !row || row.bookmarkMs === null || bookmarkEligible(row.bookmarkMs, duration)) return;
      db.prepare('UPDATE viewing_state SET bookmarkMs = NULL, version = version + 1 WHERE videoId = ?').run(videoId);
      project('viewing', videoId, viewingValue(videoId, selectState.get(videoId)));
    });
  }

  function apply({ videoId, baseVersion, generation, event, playId, positionMs, durationMs }) {
    if (!ms(baseVersion) || !ms(positionMs) || (durationMs !== null && !positiveMs(durationMs)) ||
        typeof playId !== 'string' || !playPattern.test(playId) || !['start', 'progress', 'complete'].includes(event)) {
      throw invalid();
    }
    const info = infoFor(videoId);
    checkGeneration(generation);
    const row = selectState.get(videoId);
    const session = selectSession.get(playId);
    if ((row?.version ?? 0) !== baseVersion) throw stale();
    // The epoch rejects pre-clear requests; it does not stop an active play.
    if (event === 'start' ? session :
      (!session || row?.playId !== playId || session.videoId !== videoId || session.completed)) {
      throw stale();
    }

    const duration = durationMs ?? info.durationMs;
    if (positiveMs(duration) && positionMs > duration) throw invalid();
    const completed = event === 'complete';
    let bookmarkMs = row?.bookmarkMs ?? null;
    if (completed) bookmarkMs = null;
    else if (positiveMs(duration)) bookmarkMs = bookmarkEligible(positionMs, duration) ? positionMs : null;

    recordEvent(event, videoId, playId, generation);
    const version = baseVersion + 1;
    db.prepare(`INSERT INTO viewing_state VALUES (?, ?, ?, 1, ?, ?)
      ON CONFLICT(videoId) DO UPDATE SET version = excluded.version, playId = excluded.playId,
      viewed = 1, completed = excluded.completed, bookmarkMs = excluded.bookmarkMs`)
      .run(videoId, version, playId, Number(completed), bookmarkMs);
    const viewing = { videoId, version, viewed: true, completed, bookmarkMs };
    project('viewing', videoId, viewing);
    return { viewing, generation };
  }
  // @relation(RF-SW-MEDIA-REC-026, RF-SW-MEDIA-REC-027, scope=range_end)

  // @relation(RF-SW-MEDIA-REC-027, scope=range_start, role=Implementation)
  function recordEvent(event, videoId, playId, generation) {
    if (event === 'progress') return;
    const id = historyId(playId);
    if (event === 'start') {
      const startedAt = now();
      db.prepare('INSERT INTO viewing_sessions (playId, videoId, generation) VALUES (?, ?, ?)').run(playId, videoId, generation);
      db.prepare('INSERT INTO viewing_history VALUES (?, ?, ?, NULL)').run(id, videoId, startedAt);
      project('history', id, { id, videoId, startedAt, completedAt: null });
    } else {
      db.prepare('UPDATE viewing_sessions SET completed = 1 WHERE playId = ?').run(playId);
      const completedAt = now();
      const { changes } = db.prepare('UPDATE viewing_history SET completedAt = ? WHERE id = ?').run(completedAt, id);
      if (changes) project('history', id, { ...selectHistory.get(id) });
    }
  }

  function bump(generation) {
    generation++;
    db.prepare('UPDATE viewing_generation SET generation = ? WHERE id = 1').run(generation);
    project('history-generation', 'history', { generation });
    return { generation };
  }

  function removeHistory({ id, generation }) {
    if (typeof id !== 'string' || !idPattern.test(id)) throw invalid();
    checkGeneration(generation);
    if (!db.prepare('DELETE FROM viewing_history WHERE id = ?').run(id).changes) throw missing();
    project('history', id, null);
    return bump(generation);
  }

  function clearHistory({ generation }) {
    checkGeneration(generation);
    for (const { id } of db.prepare('SELECT id FROM viewing_history ORDER BY id').iterate()) project('history', id, null);
    db.exec('DELETE FROM viewing_history');
    return bump(generation);
  }
  // @relation(RF-SW-MEDIA-REC-027, scope=range_end)

  return { state, apply, reconcileDuration, removeHistory, clearHistory };
}
