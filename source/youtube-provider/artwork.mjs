import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { crc32, inflateSync } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { abortError, checkAbort, ProviderError, throttle } from './tools.mjs';

const HOSTS = { g: 'yt3.ggpht.com', u: 'yt3.googleusercontent.com' };
const VIDEO_HOST = 'i.ytimg.com';
// A private rendition selector, never an extractor URL. REC pins the first
// validated raster in its write-once cache under the video's scoped ID.
export const VIDEO_THUMBNAIL = 'thumbnail:mq:v1';
const ASSET = /^[A-Za-z0-9_-]{24,196}$/;
const LIMIT = 262144;
const sizeOK = (w, h) => w > 0 && w <= 512 && h > 0 && h <= 512;

// @relation(RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-025, scope=range_start, role=Implementation)
export function artworkKey(raw) {
  // Only extract opaque yt3 tokens here. Standard video thumbnails are
  // addressed separately using the catalog's video key, not a supplied URL.
  const candidates = Array.isArray(raw.thumbnails) ? raw.thumbnails.slice(-64).reverse() : [];
  for (const value of [raw.thumbnail, ...candidates.map(x => x?.url)]) {
    if (typeof value !== 'string' || value.length > 512) continue;
    let url;
    try { url = new URL(value); } catch { continue; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) continue;
    const host = Object.keys(HOSTS).find(key => HOSTS[key] === url.hostname);
    const token = url.pathname.slice(1).split('=')[0];
    if (host && ASSET.test(token) && /^\/[A-Za-z0-9_-]+(?:=[A-Za-z0-9_-]+)?$/.test(url.pathname)) return `avatar:${host}:${token}`;
  }
  return null;
}

export function artworkURL(kind, key, videoKey) {
  if (kind === 'video' && key === VIDEO_THUMBNAIL && typeof videoKey === 'string' && /^[A-Za-z0-9_-]{11}$/.test(videoKey)) {
    return new URL(`https://${VIDEO_HOST}/vi/${videoKey}/mqdefault.jpg`);
  }
  const match = typeof key === 'string' && /^avatar:([gu]):([A-Za-z0-9_-]{24,196})$/.exec(key);
  if (!['video', 'playlist'].includes(kind) || !match) throw new ProviderError('unavailable');
  return new URL(`https://${HOSTS[match[1]]}/${match[2]}=s512`);
}

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_ANCILLARY = { sRGB: [1], pHYs: [9], gAMA: [4], cHRM: [32], sBIT: [1, 2, 3, 4], bKGD: [1, 2, 6] };
function png(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG)) return false;
  let rowSizes, palette = false, indexed = false, dataEnded = false;
  const idat = [];
  for (let i = 8; i + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(i), end = i + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(i + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString('latin1', i + 4, i + 8);
    const data = bytes.subarray(i + 8, end);
    if (i === 8 && type !== 'IHDR') return false;
    if (type === 'IHDR') {
      if (i !== 8 || length !== 13) return false;
      const w = data.readUInt32BE(), h = data.readUInt32BE(4);
      const depth = data[8], color = data[9];
      const modes = { 0: [1, 1, 2, 4, 8, 16], 2: [3, 8, 16], 3: [1, 1, 2, 4, 8], 4: [2, 8, 16], 6: [4, 8, 16] };
      const [channels, ...depths] = modes[color] ?? [];
      if (!sizeOK(w, h) || !depths.includes(depth) || data[10] || data[11] || data[12] > 1) return false;
      indexed = color === 3;
      const passes = data[12] ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
      rowSizes = [];
      for (const [x, y, dx, dy] of passes) {
        const width = Math.ceil((w - x) / dx), height = Math.ceil((h - y) / dy);
        if (width > 0 && height > 0) rowSizes.push(...Array(height).fill(1 + Math.ceil(width * depth * channels / 8)));
      }
    } else if (type === 'PLTE') {
      if (palette || idat.length || !length || length > 768 || length % 3) return false;
      palette = true;
    } else if (type === 'IDAT') {
      if (dataEnded || (indexed && !palette)) return false;
      idat.push(data);
    } else if (type === 'IEND') {
      if (length || !idat.length || end + 4 !== bytes.length) return false;
      const size = rowSizes.reduce((a, b) => a + b, 0);
      const encoded = Buffer.concat(idat);
      const { buffer, engine } = inflateSync(encoded, { maxOutputLength: size, info: true });
      if (buffer.length !== size || engine.bytesWritten !== encoded.length) return false;
      let row = 0;
      for (const width of rowSizes) {
        if (buffer[row] > 4) return false;
        row += width;
      }
      return true;
    } else {
      // No text, EXIF, opaque metadata or additional animation frames.
      if (type === 'tRNS' ? length < 1 || length > (indexed ? 256 : 6)
        : !Object.hasOwn(PNG_ANCILLARY, type) || !PNG_ANCILLARY[type].includes(length)) return false;
      if (idat.length) dataEnded = true;
    }
    i = end + 4;
  }
  return false;
}

function jpeg(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let start = 2, keptFrom = 0, frame = false, scan = false, quant = false, huffman = false;
  const kept = [];
  while (start < bytes.length) {
    const markerStart = start;
    if (bytes[start++] !== 0xff) return false;
    while (bytes[start] === 0xff) start++;
    const marker = bytes[start++];
    if (marker === 0xd9) return frame && scan && start === bytes.length
      ? kept.length ? Buffer.concat([...kept, bytes.subarray(keptFrom)]) : bytes : null;
    if (start + 2 > bytes.length) return false;
    const length = bytes.readUInt16BE(start), data = start + 2, end = start + length;
    if (length < 2 || end > bytes.length) return false;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (frame || length < 8 || bytes[data] !== 8) return false;
      const height = bytes.readUInt16BE(data + 1), width = bytes.readUInt16BE(data + 3), components = bytes[data + 5];
      if (!sizeOK(width, height) || ![1, 3].includes(components) || length !== 8 + 3 * components) return false;
      frame = true;
    } else if (marker === 0xdb) quant = length > 3;
    else if (marker === 0xc4) huffman = length > 19;
    else if (marker === 0xda) {
      const components = bytes[data];
      if (!frame || !quant || !huffman || ![1, 2, 3].includes(components) || length !== 6 + 2 * components) return false;
      start = end;
      while (start < bytes.length - 1) {
        if (bytes[start] !== 0xff) { start++; continue; }
        const code = bytes[start + 1];
        if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) { start += 2; continue; }
        break;
      }
      if (start === end) return false;
      scan = true;
      continue;
    } else if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef)) {
      // Preserve only the small, fixed JFIF header (no embedded thumbnail).
      if (!(marker === 0xe0 && length === 16 && bytes.toString('latin1', data, data + 5) === 'JFIF\0'
          && bytes[end - 2] === 0 && bytes[end - 1] === 0)) {
        kept.push(bytes.subarray(keptFrom, markerStart));
        keptFrom = end;
      }
    } else if (marker !== 0xdd) return false;
    start = end;
  }
  return false;
}

function checkedRaster(bytes) {
  if (bytes.length > LIMIT) return null;
  try {
    if (png(bytes)) return { mime: 'image/png', bytes };
    const image = jpeg(bytes);
    if (image) return { mime: 'image/jpeg', bytes: image };
  } catch { /* Invalid compressed data or headers. */ }
  return null;
}

export const rasterMime = bytes => checkedRaster(bytes)?.mime ?? null;

function publicIP(record) {
  try {
    const address = ipaddr.parse(record.address);
    if (address.range() !== 'unicast') return false;
    return record.family === 4 ? address.kind() === 'ipv4'
      : record.family === 6 && address.kind() === 'ipv6' && address.match(ipaddr.parse('2000::'), 3);
  } catch { return false; }
}

export async function fetchRaster(url, signal, { lookup = dnsLookup, request = httpsRequest, now = Date.now } = {}) {
  checkAbort(signal);
  if (!(url instanceof URL) || url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) {
    throw new ProviderError('unavailable');
  }
  if (url.hostname === VIDEO_HOST ? !/^\/vi\/[A-Za-z0-9_-]{11}\/mqdefault\.jpg$/.test(url.pathname)
    : !Object.values(HOSTS).includes(url.hostname) || !/^\/[A-Za-z0-9_-]{24,196}=s512$/.test(url.pathname)) {
    throw new ProviderError('unavailable');
  }
  const timeout = AbortSignal.timeout(15_000);
  const deadline = signal ? AbortSignal.any([timeout, signal]) : timeout;
  let cancel;
  try {
    const stop = new Promise((_, reject) => {
      cancel = () => reject(abortError());
      deadline.addEventListener('abort', cancel, { once: true });
    });
    const addresses = await Promise.race([lookup(url.hostname, { all: true }), stop]);
    checkAbort(deadline);
    if (!addresses.length || !addresses.every(publicIP)) throw new ProviderError('unavailable');
    const chosen = addresses[0];
    return await Promise.race([stop, new Promise((resolve, reject) => {
      const req = request(url, {
        agent: false, signal: deadline, family: chosen.family, autoSelectFamily: false,
        lookup: (_name, _options, done) => done(null, chosen.address, chosen.family),
        headers: { accept: 'image/png, image/jpeg', 'accept-encoding': 'identity' },
      }, (res) => {
        res.on('error', reject);
        if (res.statusCode === 429 || (res.statusCode === 503 && res.headers['retry-after'])) {
          res.destroy(); reject(throttle(now(), res.headers['retry-after'])); return;
        }
        if (res.statusCode === 404 || res.statusCode === 410) {
          res.destroy(); reject(new ProviderError('artwork_missing')); return;
        }
        const mime = res.headers['content-type']?.split(';')[0].trim();
        // An access block or service error page is not evidence of a bad image.
        if (res.statusCode !== 200 || res.headers['content-encoding'] || !mime?.startsWith('image/')) {
          res.destroy(); reject(new ProviderError('unavailable')); return;
        }
        if (Number(res.headers['content-length']) > LIMIT) {
          res.destroy(); reject(new ProviderError('invalid_output')); return;
        }
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size > LIMIT) { res.destroy(); reject(new ProviderError('invalid_output')); }
          else chunks.push(chunk);
        });
        res.once('end', () => {
          const image = checkedRaster(Buffer.concat(chunks));
          if (!image || image.mime !== mime) {
            reject(new ProviderError('invalid_output'));
          } else resolve(image);
        });
      });
      req.on('error', reject);
      req.end();
    })]);
  } catch (e) {
    checkAbort(signal);
    throw e instanceof ProviderError ? e : new ProviderError('network');
  } finally { deadline.removeEventListener('abort', cancel); }
}
// @relation(RF-SW-MEDIA-REC-006, RF-SW-MEDIA-REC-025, scope=range_end)
