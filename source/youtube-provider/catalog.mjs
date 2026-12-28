import { artworkKey } from './artwork.mjs';
import { checkAbort, decodeJSON, ProviderError } from './tools.mjs';

export const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^(?:WL|LL|[A-Za-z0-9_-]{10,96})$/;
const OCCURRENCE = /^[A-Za-z0-9_-]{1,128}$/;
const BASE = 'https://www.youtube.com';
const LIBRARY = `${BASE}/feed/playlists`;
const MAX_PLAYLISTS = 2048;
const MAX_ENTRIES = 100_000;

export const durationMs = (seconds) => {
  if (!['number', 'string'].includes(typeof seconds) || !/^\d+(?:\.\d+)?$/.test(String(seconds))) return null;
  const ms = Math.round(Number(seconds) * 1000);
  return Number.isSafeInteger(ms) ? ms : null;
};
const present = (value) => value && typeof value === 'object' && !Array.isArray(value);

function date(entry) {
  for (const value of [entry.timestamp, entry.release_timestamp]) {
    if (Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 1000)) return value * 1000;
  }
  for (const key of ['upload_date', 'release_date']) {
    const value = entry[key];
    if (typeof value !== 'string' || !/^\d{8}$/.test(value)) continue;
    const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === iso) return iso;
  }
  return null;
}
function availability(raw) {
  const reason = typeof raw.title === 'string' ? raw.title.trim().toLowerCase() : '';
  if (raw.availability === 'private' || reason === '[private video]') return 'private';
  if (raw.availability === 'deleted' || reason === '[deleted video]') return 'deleted';
  if (['premium_only', 'subscriber_only', 'needs_auth', 'restricted'].includes(raw.availability)) return 'restricted';
  if (raw.availability === 'unavailable' || ['[unavailable video]', '[video unavailable]'].includes(reason)) return 'unavailable';
  if (['public', 'unlisted', 'available'].includes(raw.availability)) return 'available';
  return 'unknown';
}

function stringCleaner(credentialValues, privatePaths) {
  const needles = [...new Set([...credentialValues, ...privatePaths])].filter(Boolean);
  return {
    secret: (value) => needles.some(needle => value.includes(needle)),
    text(value) {
      if (typeof value !== 'string') return null;
      let clean = value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ');
      for (const needle of needles) clean = clean.replaceAll(needle, ' ');
      clean = clean.replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.|\/\/)[^\s<>]+/gi, ' ').replace(/\s+/gu, ' ').trim();
      let bytes = 0, result = '';
      for (const char of clean) {
        bytes += Buffer.byteLength(char);
        if (bytes > 1024) break;
        result += char;
      }
      return result.trimEnd() || null;
    },
  };
}

function confirm(body, id) {
  if (!present(body) || body._type !== 'playlist' || body.extractor_key !== 'YoutubeTab' || body.id !== id
      || !Array.isArray(body.entries)) throw new ProviderError('incomplete');
  if (body.entries.length !== body.playlist_count || body.entries.length > MAX_ENTRIES
      || body.continuation != null || body.nextPageToken != null || body.has_more === true
      || (body.requested_entries != null && (!Array.isArray(body.requested_entries)
        || body.requested_entries.length !== body.entries.length || body.requested_entries.some((position, i) => position !== i + 1)))) {
    throw new ProviderError('pagination');
  }
  return body;
}

function normalizeEntries(entries, clean) {
  const counts = new Map(), occurrenceKeys = new Set();
  return entries.map((item, i) => {
    if (!(item === null || present(item))) throw new ProviderError('incomplete');
    const raw = item ?? {};
    if (raw.playlist_index != null && raw.playlist_index !== i + 1) throw new ProviderError('pagination');
    const videoKey = typeof raw.id === 'string' && VIDEO_ID.test(raw.id) && !clean.secret(raw.id) ? raw.id : null;
    const state = availability(raw);
    if (!videoKey && item !== null && !['private', 'deleted', 'restricted', 'unavailable'].includes(state)) {
      throw new ProviderError('incomplete');
    }
    const stem = videoKey ?? 'unavailable';
    const nth = counts.get(stem) ?? 0;
    counts.set(stem, nth + 1);
    const native = raw.set_video_id;
    const occurrenceKey = typeof native === 'string' && OCCURRENCE.test(native) && !clean.secret(native)
      ? `p:${native}` : `f:${stem}:${nth}`;
    if (occurrenceKeys.has(occurrenceKey)) throw new ProviderError('pagination');
    occurrenceKeys.add(occurrenceKey);
    const art = artworkKey(raw);
    return { occurrenceKey, videoKey, title: clean.text(raw.title), channel: clean.text(raw.channel ?? raw.uploader),
      durationMs: durationMs(raw.duration), artworkKey: art && !clean.secret(art) ? art : null,
      publishedAt: date(raw), availability: state };
  });
}

// @relation(RF-SW-MEDIA-REC-003, RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-008, scope=range_start, role=Implementation)
export async function discoverLists(tools, { signal, onStart, credentialValues, privatePaths }) {
  const clean = stringCleaner(credentialValues, privatePaths);
  // yt-dlp exhausts its continuation iterator before emitting single JSON. Treat
  // warnings, feed loops, gaps and extractor/identity changes as unconfirmed.
  async function list(url, id, start) {
    checkAbort(signal);
    const raw = await tools.extractor(['--verbose', '--flat-playlist', '--skip-download', '--dump-single-json', '--', url], {
      mode: 'catalog', signal, start,
    });
    return confirm(decodeJSON(raw, 'incomplete'), id);
  }
  const index = await list(LIBRARY, 'playlists', onStart);
  const ids = new Set(['WL', 'LL']);
  for (const item of index.entries) {
    if (!present(item) || typeof item.id !== 'string' || !PLAYLIST_ID.test(item.id) || clean.secret(item.id)
        || (item.ie_key != null && !['YoutubeTab', 'YoutubePlaylist'].includes(item.ie_key))) {
      throw new ProviderError('incomplete');
    }
    ids.add(item.id);
  }
  if (ids.size > MAX_PLAYLISTS) throw new ProviderError('pagination');
  const playlists = [];
  let entries = 0;
  for (const id of ids) {
    const body = await list(`${BASE}/playlist?list=${id}`, id);
    entries += body.entries.length;
    if (entries > MAX_ENTRIES) throw new ProviderError('pagination');
    const key = id === 'WL' ? 'watch-later' : id === 'LL' ? 'liked-videos' : `playlist:${id}`;
    const art = artworkKey(body);
    playlists.push({ key, title: clean.text(body.title), artworkKey: art && !clean.secret(art) ? art : null,
      entries: normalizeEntries(body.entries, clean) });
  }
  return { playlists };
}
// @relation(RF-SW-MEDIA-REC-003, RF-SW-MEDIA-REC-005, RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-008, scope=range_end)
