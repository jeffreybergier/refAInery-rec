import { createHash } from 'node:crypto';
import { VIDEO_THUMBNAIL } from '../youtube-provider/artwork.mjs';

export function migrateRecords(db) {
  db.exec(`
    CREATE TABLE yt_playlists (
      id TEXT PRIMARY KEY, provider_key TEXT UNIQUE NOT NULL,
      artwork_id TEXT UNIQUE, artwork_key TEXT, record TEXT NOT NULL
    ) STRICT;
    CREATE TABLE yt_videos (
      id TEXT PRIMARY KEY, video_key TEXT UNIQUE NOT NULL,
      artwork_id TEXT UNIQUE, artwork_key TEXT, record TEXT NOT NULL
    ) STRICT;
    CREATE TABLE yt_entries (
      id TEXT PRIMARY KEY, playlist_id TEXT NOT NULL REFERENCES yt_playlists(id),
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0), record TEXT NOT NULL,
      UNIQUE (playlist_id, ordinal)
    ) STRICT;
  `);
}

const identity = (...parts) => createHash('sha256').update(JSON.stringify(['youtube', ...parts])).digest('hex');
const availabilityValues = new Set(['available', 'private', 'deleted', 'restricted', 'unavailable', 'unknown']);
const validMs = (n) => Number.isSafeInteger(n) && n >= 0;
const invalid = () => Object.assign(new Error('Incomplete YouTube catalog'), { code: 'incomplete', retryAt: null });

function text(value) {
  if (typeof value !== 'string') return null;
  const clean = value.toWellFormed().replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .replace(/(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+|(?:^|(?<=\s))(?:~\/|\/\w|[a-z]:\\)\S*/giu, '[redacted]').trim();
  let length = 0;
  let end = 0;
  for (const char of clean) {
    length += Buffer.byteLength(char);
    if (length > 1024) break;
    end += char.length;
  }
  return clean.slice(0, end) || null;
}

function publication(value) {
  if (validMs(value) && value <= 8.64e15) return value;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(value) ? value : null;
}

// Opaque version tokens, not paths, URLs, signed queries or provider diagnostics.
const artwork = (key) => typeof key === 'string' && /^[A-Za-z0-9_:.~-]{1,1024}$/.test(key) ? key : null;
const artworkId = (kind, id, key) => key === null ? null : identity('artwork', kind, id, key);
const readRecord = (row) => row ? JSON.parse(row.record) : null;
const canShowArtwork = (availability) => availability === 'available' || availability === 'unknown';

// @relation(RF-SW-MEDIA-REC-003, RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-008, scope=range_start, role=Implementation)
function candidates(input, getVideo) {
  if (!Array.isArray(input?.playlists)) throw invalid();
  const playlists = new Map();
  const videos = new Map();
  const entries = new Map();
  for (const list of input.playlists) {
    const key = list?.key;
    const kind = key === 'watch-later' ? 'watch-later' : key === 'liked-videos' ? 'liked' : 'playlist';
    if (typeof key !== 'string' || (kind === 'playlist' && !/^playlist:.+$/.test(key)) || !Array.isArray(list.entries)) throw invalid();
    const playlistId = identity('playlist', key);
    if (playlists.has(playlistId)) throw invalid();
    const art = artwork(list.artworkKey);
    playlists.set(playlistId, { key, art, value: { id: playlistId, kind, title: text(list.title),
      artworkId: artworkId('playlist', playlistId, art), entryCount: list.entries.length } });
    for (const [ordinal, item] of list.entries.entries()) {
      const occurrence = item?.occurrenceKey;
      if (typeof occurrence !== 'string' || !/^(?:p|f):.+$/.test(occurrence) ||
          !(item.videoKey === null || (typeof item.videoKey === 'string' && /^[A-Za-z0-9_-]{11}$/.test(item.videoKey))) ||
          !availabilityValues.has(item.availability)) throw invalid();
      const entryId = identity('entry', playlistId, occurrence);
      if (entries.has(entryId)) throw invalid();
      const videoId = item.videoKey === null ? null : identity('video', item.videoKey);
      const title = text(item.title);
      entries.set(entryId, { id: entryId, playlistId, ordinal, videoId, title, availability: item.availability });
      if (videoId === null) continue;
      const previous = videos.get(videoId);
      const stored = previous ? previous.stored : getVideo(videoId);
      const prior = previous?.value ?? readRecord(stored);
      // Unknown is not an explicit change; later explicit observations win.
      const availability = item.availability === 'unknown' ? prior?.availability ?? 'unknown' : item.availability;
      const priorArt = previous ? previous.art : stored?.artwork_key;
      const art = canShowArtwork(availability)
        ? artwork(item.artworkKey) ?? priorArt ?? (item.artworkKey == null ? VIDEO_THUMBNAIL : null) : null;
      videos.set(videoId, { key: item.videoKey, art, stored, value: { id: videoId,
        title: title ?? prior?.title ?? null, channel: text(item.channel) ?? prior?.channel ?? null,
        durationMs: validMs(item.durationMs) && item.durationMs > 0 ? item.durationMs : prior?.durationMs ?? null,
        artworkId: artworkId('video', videoId, art), publishedAt: publication(item.publishedAt) ?? prior?.publishedAt ?? null,
        availability } });
    }
  }
  return { playlists, videos, entries };
}
// @relation(RF-SW-MEDIA-REC-003, RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-008, scope=range_end)

export function catalogRecords({ db, project }) {
  const getPlaylist = db.prepare('SELECT 1 FROM yt_playlists WHERE id = ?');
  const getVideo = db.prepare('SELECT * FROM yt_videos WHERE id = ?');
  const getSnapshot = db.prepare('SELECT record FROM yt_entries WHERE playlist_id = ? ORDER BY ordinal');
  const oldPlaylists = db.prepare('SELECT id, record FROM yt_playlists');
  const oldEntries = db.prepare('SELECT id, ordinal, record FROM yt_entries');
  const removePlaylist = db.prepare('DELETE FROM yt_playlists WHERE id = ?');
  const removeEntry = db.prepare('DELETE FROM yt_entries WHERE id = ?');
  const putPlaylist = db.prepare(`INSERT INTO yt_playlists VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET artwork_id=excluded.artwork_id, artwork_key=excluded.artwork_key, record=excluded.record`);
  const putVideo = db.prepare(`INSERT INTO yt_videos VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET artwork_id=excluded.artwork_id, artwork_key=excluded.artwork_key, record=excluded.record`);
  const putEntry = db.prepare(`INSERT INTO yt_entries VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET record=excluded.record`);
  // The private record retains its candidate ID even while the public snapshot
  // shows a placeholder. Refreshing metadata must not reset a retry deadline.
  const enqueue = db.prepare('INSERT OR IGNORE INTO yt_artwork(id) VALUES (?)');
  const ready = db.prepare("SELECT 1 FROM yt_artwork WHERE id=? AND state='ready'");
  const owner = db.prepare(`SELECT 'video' AS kind, record FROM yt_videos WHERE artwork_id=?
    UNION ALL SELECT 'playlist', record FROM yt_playlists WHERE artwork_id=?`);
  function projectCandidate(kind, value) {
    if (value.artworkId) {
      enqueue.run(value.artworkId);
      if (!ready.get(value.artworkId)) value = { ...value, artworkId: null };
    }
    project(kind, value.id, value);
  }
  const playlistArt = db.prepare('SELECT artwork_key FROM yt_playlists WHERE artwork_id = ?');
  const videoArt = db.prepare('SELECT artwork_key, video_key FROM yt_videos WHERE artwork_id = ?');
  const missingArt = db.prepare(`SELECT id, video_key, record FROM yt_videos
    WHERE artwork_id IS NULL AND id > ? ORDER BY id LIMIT 128`);

  return {
    // @relation(RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-007, scope=range_start, role=Implementation)
    // Upgrade existing projections locally during recovery. No discovery,
    // video acquisition, or thumbnail I/O is needed to issue an artwork ID.
    backfillThumbnails() {
      let after = '';
      for (;;) {
        const batch = missingArt.all(after);
        if (!batch.length) return;
        for (const row of batch) {
          after = row.id;
          const value = readRecord(row);
          if (!canShowArtwork(value.availability) || !/^[A-Za-z0-9_-]{11}$/.test(row.video_key)) continue;
          value.artworkId = artworkId('video', row.id, VIDEO_THUMBNAIL);
          putVideo.run(row.id, row.video_key, value.artworkId, VIDEO_THUMBNAIL, JSON.stringify(value));
          projectCandidate('video', value);
        }
      }
    },
    prepare: (input) => candidates(input, (id) => getVideo.get(id)),
    commit({ playlists, videos, entries }) {
      // Vacate old ordinals before inserting moves (including swaps). Only
      // publish tombstones for true removals, not for internal delete/reinsert.
      const previousEntries = new Map();
      for (const row of oldEntries.all()) {
        const next = entries.get(row.id);
        previousEntries.set(row.id, row.record);
        if (!next || next.ordinal !== row.ordinal) removeEntry.run(row.id);
        if (!next) project('entry', row.id, null);
      }
      const previousPlaylists = new Map();
      for (const row of oldPlaylists.all()) {
        previousPlaylists.set(row.id, row.record);
        if (!playlists.has(row.id)) {
          removePlaylist.run(row.id);
          project('playlist', row.id, null);
        }
      }
      for (const [id, { key, art, value }] of playlists) {
        const json = JSON.stringify(value);
        if (previousPlaylists.get(id) === json) continue;
        putPlaylist.run(id, key, value.artworkId, art, json);
        projectCandidate('playlist', value);
      }
      for (const [id, { key, art, value, stored }] of videos) {
        const json = JSON.stringify(value);
        if (stored?.record === json) continue;
        putVideo.run(id, key, value.artworkId, art, json);
        projectCandidate('video', value);
      }
      for (const [id, value] of entries) {
        const json = JSON.stringify(value);
        if (previousEntries.get(id) === json) continue;
        putEntry.run(id, value.playlistId, value.ordinal, json);
        project('entry', id, value);
      }
    },
    snapshot: (id) => typeof id === 'string' && getPlaylist.get(id) ? getSnapshot.all(id).map(readRecord) : null,
    // @relation(RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-007, scope=range_end)
    video: (id) => typeof id === 'string' ? readRecord(getVideo.get(id)) : null,
    source(id) {
      const row = typeof id === 'string' ? getVideo.get(id) : null;
      return row ? { videoKey: row.video_key, availability: readRecord(row).availability } : null;
    },
    projectArtwork(id) {
      const row = owner.get(id, id);
      if (row) projectCandidate(row.kind, readRecord(row));
    },
    artworkReady: id => !!ready.get(id) && !!owner.get(id, id),
    artworkTarget(id) {
      if (typeof id !== 'string') return null;
      const video = videoArt.get(id);
      if (video?.artwork_key === VIDEO_THUMBNAIL) return { kind: 'video', key: VIDEO_THUMBNAIL, videoKey: video.video_key };
      if (video) return { kind: 'video', key: video.artwork_key };
      const playlist = playlistArt.get(id);
      return playlist ? { kind: 'playlist', key: playlist.artwork_key } : null;
    },
  };
}
