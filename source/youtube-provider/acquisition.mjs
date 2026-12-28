import { constants as C } from 'node:fs';
import { chmod, link, lstat, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { durationMs } from './catalog.mjs';
import { openPrivateDir } from './credentials.mjs';
import { checkAbort, decodeJSON, ProviderError } from './tools.mjs';

const GOOD_AVC = /^avc1\.(42|4d|64)[\da-f]{2}(0[9a-f]|1[0-9a-f])$/i;
const GOOD_AAC = /^mp4a\.40\.2$/i;
const VIDEO_PROFILES = new Set(['Constrained Baseline', 'Baseline', 'Main', 'High']);
const rateOK = rate => typeof rate === 'number' && rate > 0 && rate <= 30;
const bytes = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;

function supportedURL(value) {
  if (typeof value !== 'string' || value.length > 8192) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash
      && /^(?:[a-z0-9-]+\.)+googlevideo\.com$/.test(u.hostname) && u.pathname === '/videoplayback';
  } catch { return false; }
}
function choose(formats) {
  const direct = formats.filter(f => f && ['mp4', 'm4a'].includes(f.ext) && f.protocol === 'https'
    && /^[-\w.]{1,80}$/.test(f.format_id ?? '') && !f.has_drm && supportedURL(f.url));
  const video = direct.filter(f => f.ext === 'mp4' && Number.isInteger(f.height) && f.height > 0 && f.height <= 720
    && (f.width == null || (Number.isInteger(f.width) && f.width > 0 && f.width <= 1280))
    && (f.fps == null || rateOK(f.fps)) && GOOD_AVC.test(f.vcodec ?? '')
    && (GOOD_AAC.test(f.acodec ?? '') || f.acodec === 'none'));
  const sound = f => GOOD_AAC.test(f.acodec ?? '') && (f.audio_channels == null || [1, 2].includes(f.audio_channels))
    && (f.asr == null || (Number.isInteger(f.asr) && f.asr > 0 && f.asr <= 48000));
  const audio = direct.filter(f => f.ext === 'm4a' && f.vcodec === 'none' && sound(f))
    .sort((a, b) => (bytes(b.abr) ?? 0) - (bytes(a.abr) ?? 0))[0];
  const best = video.filter(v => v.acodec === 'none' ? audio : sound(v))
    .sort((a, b) => b.height - a.height || (b.width ?? 0) - (a.width ?? 0) || (b.fps ?? 0) - (a.fps ?? 0)
      || Number(b.acodec !== 'none') - Number(a.acodec !== 'none') || (bytes(b.tbr) ?? 0) - (bytes(a.tbr) ?? 0))[0];
  if (!best) throw new ProviderError('no_compatible_source');
  return best.acodec === 'none' ? [best, audio] : [best];
}

function progressReader(report) {
  let carry = '';
  return (chunk) => {
    const lines = (carry + chunk.toString()).split('\n');
    carry = lines.pop();
    if (carry.length > 2048) carry = '';
    for (const line of lines) {
      const fields = /^rec-progress:(\d+)\t(\d+|NA)\t(\d+(?:\.\d+)?|NA)\s*$/.exec(line);
      if (fields && Number.isSafeInteger(+fields[1])) report(+fields[1], bytes(+fields[2]), durationMs(fields[3]));
    }
  };
}

async function fileBytes(file) {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || !bytes(stat.size) || stat.uid !== process.getuid() || stat.nlink !== 1) throw new ProviderError('invalid_output');
  return stat.size;
}
const INPUT = ['-protocol_whitelist', 'file', '-f', 'mov', '-enable_drefs', '0'];
const ffmpeg = ['-nostdin', '-hide_banner', '-v', 'error', '-xerror'];
const invalid = () => new ProviderError('invalid_output');
async function probe(tools, file, signal, expected, complete = false) {
  const info = decodeJSON(await tools.av('ffprobe', ['-hide_banner', '-v', 'error', ...INPUT,
    ...(complete ? ['-count_packets'] : []), '-show_streams', '-show_format', '-of', 'json', '-i', file], {
    signal, failure: 'invalid_output', timeout: complete ? 600_000 : 60_000,
  }), 'invalid_output');
  if (!Array.isArray(info?.streams) || info.streams.length !== expected.length
      || !info.format?.format_name?.split(',').includes('mp4') || !durationMs(info.format.duration)) throw invalid();
  for (const track of expected) {
    if (info.streams.filter(s => s?.codec_type === track).length !== 1) throw invalid();
  }
  for (const s of info.streams) {
    if (!durationMs(s.duration) || (complete && !bytes(Number(s.nb_read_packets)))) throw invalid();
    if (s.codec_type === 'video') {
      const [numerator, denominator] = (s.avg_frame_rate ?? '').split('/').map(Number);
      if (s.codec_name !== 'h264' || !VIDEO_PROFILES.has(s.profile) || !Number.isInteger(s.level)
          || s.level <= 0 || s.level > 31 || s.pix_fmt !== 'yuv420p' || s.field_order !== 'progressive'
          || !Number.isInteger(s.width) || s.width <= 0 || s.width > 1280 || !Number.isInteger(s.height) || s.height <= 0 || s.height > 720
          || (s.sample_aspect_ratio && s.sample_aspect_ratio !== '1:1') || !rateOK(numerator / denominator)
          || s.disposition?.attached_pic || s.side_data_list?.some(x => x.rotation)) throw invalid();
    } else if (s.codec_name !== 'aac' || s.profile !== 'LC' || ![1, 2].includes(s.channels)
        || !(+s.sample_rate > 0 && +s.sample_rate <= 48000)) throw invalid();
  }
  if (complete) {
    // Stream copy preserves the timelines. Reject a mux with substantial
    // leading/trailing single-track playback; allow normal encoder padding.
    const [a, b] = info.streams.map(s => {
      const start = Number(s.start_time) * 1000;
      return { start, end: start + durationMs(s.duration) };
    });
    const aligned = (x, y) => Math.abs(x - y) <= 250;
    if (!aligned(a.start, b.start) || !aligned(a.end, b.end)) throw invalid();
  }
  return durationMs(info.format.duration);
}

// Require complete top-level boxes and fast-start, non-fragmented layout.
async function verifyMP4(file) {
  const size = await fileBytes(file);
  const handle = await open(file, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const header = Buffer.alloc(16), seen = new Set();
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(header, 0, 16, offset);
      if (bytesRead < 8) throw invalid();
      const length = header.readUInt32BE(), type = header.toString('latin1', 4, 8);
      const span = length === 1 && bytesRead === 16 ? Number(header.readBigUInt64BE(8)) : length;
      if (type === 'moof' || (offset === 0 && type !== 'ftyp') || (type === 'mdat' && !seen.has('moov'))
          || !Number.isSafeInteger(span) || span < (length === 1 ? 16 : 8) || span > size - offset) throw invalid();
      seen.add(type);
      offset += span;
    }
    if (!seen.has('mdat') || !seen.has('moov')) throw invalid();
  } finally { await handle.close(); }
}

// @relation(RF-SW-MEDIA-REC-011, RF-SW-MEDIA-REC-012, RF-SW-MEDIA-REC-013, RF-SW-MEDIA-REC-015, RF-SW-MEDIA-REC-016, RF-SW-MEDIA-REC-019, scope=range_start, role=Implementation)
export async function acquireMedia(tools, cwd, { videoKey, workDir, signal, onStart, onProgress, onProcessing }) {
  await tools.ready('ffprobe', signal);
  await tools.ready('ffmpeg', signal);
  const dir = await openPrivateDir(workDir);
  await dir.close();
  const stage = await mkdtemp(join(workDir, '.yt-media-'));
  const watch = `https://www.youtube.com/watch?v=${videoKey}`;
  try {
    const info = decodeJSON(await tools.extractor(['--no-playlist', '--skip-download', '--dump-single-json', '--', watch], {
      mode: 'metadata', signal, start: onStart,
    }), 'incomplete');
    if (info?.id !== videoKey || (info._type != null && info._type !== 'video') || !Array.isArray(info.formats)) throw invalid();
    if (info.is_live || ['is_live', 'is_upcoming', 'post_live'].includes(info.live_status)) throw new ProviderError('unavailable');
    const picks = choose(info.formats);
    let prior = 0, last = null;
    const totals = picks.map(f => bytes(f.filesize));
    const progress = (received, eta, includeETA = true) => {
      const sum = totals.every(x => x !== null) ? totals.reduce((a, b) => a + b, 0) : null;
      const state = { transferredBytes: received, totalBytes: bytes(sum), etaMs: includeETA ? eta : null };
      if (!last || Object.keys(state).some(k => state[k] !== last[k])) { last = { ...state }; onProgress?.(state); }
    };
    const paths = [];
    for (const [i, selected] of picks.entries()) {
      checkAbort(signal);
      const file = join(stage, `track-${i}.${selected.ext}`);
      const manifest = `source-${i}.json`;
      // Do not let yt-dlp re-extract, reselect, refresh the URL or fall back.
      // No webpage_url, command fields, credentials or arbitrary headers are carried over.
      const { url, format_id, ext, vcodec, acodec } = selected;
      await writeFile(join(cwd, manifest), JSON.stringify({ _type: 'video', id: videoKey, title: videoKey,
        url, format_id, ext, vcodec, acodec, protocol: 'https' }), { mode: 0o600, flag: 'wx' });
      let received = 0;
      const stdout = progressReader((count, total, eta) => {
        if (count < received) return;
        received = count;
        if (total != null && total >= count) totals[i] = total;
        if (totals[i] != null && totals[i] < count) totals[i] = null;
        progress(prior + count, eta, i === picks.length - 1);
      });
      await tools.extractor(['--load-info-json', manifest, '--downloader', 'native', '--no-mtime', '--no-overwrites',
        '--newline', '--progress', '--progress-delta', '0.25', '--progress-template',
        'download:rec-progress:%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.eta)s',
        '-o', file.replaceAll('%', '%%')], { mode: 'download', signal, timeout: 1_800_000, stdout });
      const complete = await fileBytes(file);
      if (received > complete) throw invalid();
      if (totals[i] != null) totals[i] = complete;
      progress(prior + complete, null, false);
      prior += complete;
      paths.push(file);
    }

    checkAbort(signal);
    onProcessing?.();
    checkAbort(signal);
    await probe(tools, paths[0], signal, picks.length === 1 ? ['video', 'audio'] : ['video']);
    if (picks.length === 2) await probe(tools, paths[1], signal, ['audio']);
    const candidate = join(stage, 'candidate.mp4');
    await tools.av('ffmpeg', [...ffmpeg, ...paths.flatMap(path => [...INPUT, '-i', path]), '-map', '0:v:0', '-map',
      `${paths.length - 1}:a:0`, '-map_metadata', '-1', '-map_chapters', '-1', '-c', 'copy', '-movflags', '+faststart',
      '-f', 'mp4', '-n', candidate], { signal, failure: 'processing', timeout: 600_000 });
    await verifyMP4(candidate);
    const durationMs = await probe(tools, candidate, signal, ['video', 'audio'], true);
    await tools.av('ffmpeg', [...ffmpeg, ...INPUT, '-i', candidate, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], {
      signal, failure: 'invalid_output', timeout: 1_800_000,
    });
    await chmod(candidate, 0o600);
    checkAbort(signal);
    const file = join(workDir, 'result.mp4');
    await link(candidate, file); // Atomic, no clobber, same job filesystem.
    if (signal?.aborted) { await rm(file, { force: true }); checkAbort(signal); }
    return { file, durationMs };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
// @relation(RF-SW-MEDIA-REC-011, RF-SW-MEDIA-REC-012, RF-SW-MEDIA-REC-013, RF-SW-MEDIA-REC-015, RF-SW-MEDIA-REC-016, RF-SW-MEDIA-REC-019, scope=range_end)
