// Test-only preload for source/main.mjs. Redirect just its dependency imports
// to wrappers around the original exports; the daemon, scheduler and dispatch
// still run unchanged. Fail closed at the publisher transport boundary.
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { Library as ProductionLibrary } from '../source/library.mjs';
import { collect as productionCollect, media as productionMedia, download } from '../source/collector.mjs';
import { createPodcastAudio as productionAudio } from '../source/podcast-audio.mjs';
export { demand } from '../source/library.mjs';

const main = new URL('../source/main.mjs', import.meta.url).href;
const origin = process.env.PODCAST_JOURNEY_PUBLISHER;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin ?? '')) throw Error('Expected a loopback fixture publisher');
const expectedHost = 'podcast-journey.invalid';
const now = () => {
  const time = JSON.parse(readFileSync(process.env.PODCAST_JOURNEY_CLOCK, 'utf8'));
  return time.wall ? Date.now() + time.value : time.value;
};
// Public validation stays enabled. This address is a DNS fixture, never dialed.
const resolve = async host => {
  if (host !== expectedHost) throw Error('Unexpected fixture publisher hostname');
  return [{ address: '1.1.1.1', family: 4 }];
};
function get(url, headers, _addr, signal) {
  if (url.origin !== `https://${expectedHost}` || !/^\/(feed|audio\/[a-z0-9-]+\.(mp3|wav))$/.test(url.pathname)) {
    throw Error('Unexpected fixture publisher route');
  }
  return new Promise((resolve, reject) => {
    const req = httpGet(`${origin}${url.pathname}`, { agent: false, signal, headers }, res => {
      res.on('error', () => {});
      resolve({ status: res.statusCode, headers: res.headers, body: res });
    });
    req.on('error', reject);
  });
}
export class Library extends ProductionLibrary {
  constructor(path) { super(path, now); }
}
const load = (url, headers) => download(url, headers, resolve, get);
export const collect = db => productionCollect(db, now(), load);
export const media = (db, params) => productionMedia(db, params, load);
export const createPodcastAudio = (db, options) => productionAudio(db, { ...options, now, resolve, get });

// If the runner is interrupted before its cleanup, do not orphan REC.
process.once('disconnect', () => process.kill(process.pid, 'SIGTERM'));

const wrapped = new Set(['./collector.mjs', './library.mjs', './podcast-audio.mjs']);
const redirects = new Set();
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === main && wrapped.has(specifier)) {
      redirects.add(specifier);
      return { url: import.meta.url, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
// Keep the hook installed for the lifetime of the entry point. Refuse a
// production launch if the bootstrap no longer imports our fixture seams.
const check = setTimeout(() => {
  if (redirects.size !== wrapped.size) process.exit(1);
}, 500);
check.unref();
