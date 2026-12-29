import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export const feedURL = 'https://podcast-journey.invalid/feed';
export const playable = ['dawn', 'bridge', 'long'];
const definitions = {
  dawn: ['Dawn Dispatch', 25, 'wav', 116],
  bridge: ['Bridge Report', 25, 'mp3', 141],
  long: ['Long Crossing', 600, 'mp3', 102],
  missing: ['Lost Signal', 25, 'mp3', 141],
};
const run = promisify(execFile);

async function generate(directory, key, [title, seconds, extension, f]) {
  const file = join(directory, `${key}.${extension}`);
  // Synthetic voiced bursts: a changing fundamental, two harmonics and
  // syllable-like gaps. No speech samples, music, or external resources.
  const phase = `2*PI*(${f}*t+0.7*sin(2*PI*1.3*t))`;
  const formants = `sin(${phase})+0.46*sin(2*(${phase}))+0.22*sin(3*(${phase}))`;
  const envelope = 'pow(max(0,sin(2*PI*3.8*t)),2)*(0.5+0.5*sin(2*PI*0.61*t))';
  await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'lavfi',
    '-i', `aevalsrc='0.24*(${formants})*${envelope}':s=16000:d=${seconds}`,
    ...(extension === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '32k'] : ['-c:a', 'pcm_s16le']), file], { timeout: 15000 });
  return { title, seconds, extension, bytes: await readFile(file), mime: extension === 'mp3' ? 'audio/mpeg' : 'audio/wav' };
}

export async function startPublisher(directory, archive, stamp) {
  const recordings = new Map();
  for (const key of playable) recordings.set(key, await generate(directory, key, definitions[key]));
  const entries = new Map(Array.from({ length: archive }, (_, i) => [`archive-${i}`, {
    ...recordings.get('dawn'), title: `Archive ${String(i + 1).padStart(3, '0')}`, published: stamp - (archive - i) * 1000,
  }]));
  for (const [i, key] of [...playable, 'missing'].entries()) {
    entries.set(key, { ...recordings.get(key === 'missing' ? 'bridge' : key), title: definitions[key][0], published: stamp + i * 1000 });
  }
  const published = new Set([...entries.keys()].slice(0, archive));
  const audioHits = new Map(), feedHits = new Map();
  let version = 0;
  function item(key) {
    const { title, seconds, extension, bytes, mime, published } = entries.get(key);
    return `<item><guid isPermaLink="false">${key}</guid><title>${title}</title>` +
      `<pubDate>${new Date(published).toUTCString()}</pubDate><itunes:duration>${seconds}</itunes:duration>` +
      `<content:encoded><![CDATA[<h2>${title} show notes</h2><p>Field log from <strong>京都</strong>.</p>]]></content:encoded>` +
      `<enclosure url="${new URL(`/audio/${key}.${extension}`, feedURL)}" length="${bytes.length}" type="${mime}"/></item>`;
  }
  const server = createServer((req, res) => {
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    if (req.url === '/feed') {
      const etag = `"fixture-${version}"`;
      const status = req.headers['if-none-match'] === etag ? 304 : 200;
      feedHits.set(status, (feedHits.get(status) ?? 0) + 1);
      res.writeHead(status, { etag, 'content-type': 'application/rss+xml' });
      res.end(status === 304 ? undefined : `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" ` +
        `xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>Signal Workshop</title>` +
        `${[...published].reverse().map(item).join('')}</channel></rss>`);
      return;
    }
    const match = /^\/audio\/([a-z0-9-]+)\.(wav|mp3)$/.exec(req.url);
    const key = match?.[1], recording = entries.get(key);
    if (key) audioHits.set(key, (audioHits.get(key) ?? 0) + 1);
    if (!recording || key === 'missing' || recording.extension !== match[2]) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': recording.mime, 'content-length': recording.bytes.length, etag: `"${key}-v1"` });
    res.end(recording.bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    publish(keys) {
      if (!keys.every(key => playable.includes(key) || key === 'missing')) throw Error('Unknown fixture episode');
      for (const key of [...playable, 'missing']) published.delete(key);
      for (const key of keys) published.add(key);
      version++;
    },
    recording: title => [...recordings.values()].find(rec => rec.title === title),
    audioRequests: key => key ? audioHits.get(key) ?? 0 : [...audioHits.values()].reduce((a, b) => a + b, 0),
    feedReplies: status => status ? feedHits.get(status) ?? 0 : [...feedHits.values()].reduce((a, b) => a + b, 0),
    traffic: () => ({ feed: Object.fromEntries(feedHits), audio: Object.fromEntries(audioHits) }),
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}
