import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { feedURL, startPublisher } from './podcast-journey-publisher.mjs';

export const DAY = 86_400_000;
const root = resolve(import.meta.dirname, '..');
const moduleURL = new URL('../../refAInery-noc/source/', import.meta.url);
const credential = () => randomBytes(32).toString('hex');
const run = promisify(execFile);
const privateFile = { mode: 0o600 };

export async function until(label, fn, ms = 12000) {
  const end = performance.now() + ms;
  do {
    const result = await fn();
    if (result) return result;
    await delay(50);
  } while (performance.now() < end);
  throw Error(`Timed out waiting for ${label}`);
}

export async function request(base, endpoint, { query = {}, body, pat, signal } = {}) {
  const headers = { Origin: base };
  if (pat) headers.Authorization = `Bearer ${pat}`;
  if (body) Object.assign(headers, { 'Content-Type': 'application/json', 'X-RefAInery-Request': `rec-${endpoint}` });
  const result = await fetch(`${base}/api/rec/${endpoint}?${new URLSearchParams(query)}`, {
    headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(7000), redirect: 'error',
  });
  return { status: result.status, value: await result.json() };
}

async function withSiblingDeps(load) {
  // These direct dependency pins are shared with REC. Allow source-only
  // siblings without populating their node_modules or borrowing main's.
  const mess = new URL('../../refAInery-mess/source/', import.meta.url).href;
  const docDeps = new Set(['unified', 'rehype-parse', 'rehype-remark', 'remark-gfm', 'remark-stringify']);
  const hook = registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      const parent = context.parentURL ?? '';
      const shared = parent.startsWith(moduleURL.href) && specifier === 'ws' || parent.startsWith(mess) && docDeps.has(specifier);
      if (!shared || error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
      return next(specifier, { ...context, parentURL: import.meta.url });
    }
  } });
  try { return await load(); } finally { hook.deregister(); }
}

function startRec(config, state, port, publisher, clock) {
  const child = spawn(process.execPath, ['--import', './tests/podcast-journey-inject.mjs', 'source/main.mjs'], {
    cwd: root,
    env: {
      PATH: process.env.PATH, HOME: state, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state,
      REFAINERY_CONFIG_DIR: relative(root, config), REFAINERY_STATE_DIR: relative(root, state),
      REFAINERY_NOC_MODULE_PORT: String(port), PODCAST_JOURNEY_PUBLISHER: publisher, PODCAST_JOURNEY_CLOCK: clock,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let result;
  const done = new Promise(resolve => {
    child.once('exit', (code, signal) => resolve(result = { code, signal }));
    child.once('error', () => resolve(result = { code: 'spawn failure' }));
  });
  return {
    check() { if (result) throw Error(`Fixture REC exited (${result.code ?? result.signal})`); },
    wake() { this.check(); child.kill('SIGHUP'); },
    async close() {
      if (result) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try { await done; } finally { clearTimeout(timer); }
    },
  };
}

async function contextAssets(dir) {
  // NOC exposes HELM context and scoped requests only when a shell is loaded.
  // The auth journey uses HTTP directly: no built HELM or synthetic module hub.
  const shell = join(dir, 'context-shell');
  await mkdir(shell, { mode: 0o700 });
  for (const name of ['index.html', 'helm.js', 'boot.js', 'helm.css', 'helm.wasm',
    'noc-storage.mjs', 'noc-worker.mjs', 'noc-protocol.mjs', 'media-bridge.mjs',
    'media-http.mjs', 'media-player.mjs', 'media-storage.mjs']) {
    await writeFile(join(shell, name), 'Podcast HTTP integration fixture', privateFile);
  }
  return shell;
}

export async function startJourney({ archive = 0, wall = false, helmDirectory, authTest = false, signal } = {}) {
  assert.ok(!(authTest && helmDirectory), 'the auth journey does not serve a live HELM bundle');
  const { listenForFloor, listenForWeb, listenForWebListeners, createPatStore } = await withSiblingDeps(async () =>
    Object.assign({}, ...await Promise.all(['floor-hub.js', 'web.js', 'pats.js'].map(file => import(new URL(file, moduleURL))))));
  const dir = await mkdtemp(join(tmpdir(), 'podcast-journey-'));
  const cleanup = [() => rm(dir, { recursive: true, force: true })];
  let closing;
  const close = () => closing ??= (async () => {
    const errors = [];
    for (const fn of cleanup.reverse()) {
      try { await fn(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  })();
  try {
    const config = join(dir, 'config'), cfg = join(config, 'rec'), state = join(dir, 'state');
    const clock = join(dir, 'clock.json'), audio = join(state, 'rec', 'podcasts');
    const key = credential(), pat = `rfn_${credential()}`;
    const opml = `<opml><body><outline text="Field recordings"><outline text="Signal Workshop" xmlUrl="${feedURL}"/></outline></body></opml>`;
    const empty = '<opml><body/></opml>';
    const names = { news: 'subscriptions.opml', podcast: 'podcasts.opml' };
    const initial = Date.now();
    let value = wall ? 0 : initial;
    const now = () => wall ? Date.now() + value : value;
    const atomicFile = async (file, content) => {
      await writeFile(`${file}.new`, content, privateFile);
      await rename(`${file}.new`, file);
    };
    const writeClock = () => atomicFile(clock, JSON.stringify({ wall, value }));
    const at = async timestamp => {
      assert.ok(Number.isSafeInteger(timestamp) && timestamp >= now(), 'fixture clock only moves forward');
      value = wall ? timestamp - Date.now() : timestamp;
      await writeClock();
    };
    await mkdir(cfg, { recursive: true, mode: 0o700 });
    await writeFile(join(cfg, 'module.key'), key, privateFile);
    await writeFile(join(cfg, 'settings.json'), '{"refreshIntervalMinutes":1}', privateFile);
    await writeClock();
    signal?.throwIfAborted();
    const publisher = await startPublisher(dir, archive, initial);
    cleanup.push(publisher.close);
    signal?.throwIfAborted();
    const hub = await listenForFloor({ port: 0, key: credential(), modules: { rec: key } });
    cleanup.push(hub.close);
    const rec = startRec(config, state, hub.port, publisher.origin, clock);
    cleanup.push(() => rec.close());
    await until('real REC module registration (check the fixture injection and sibling sources)', async () => {
      signal?.throwIfAborted();
      rec.check();
      return (await hub.callModule('rec', 'rec.sync', {})).result;
    });

    const secondPat = authTest ? `rfn_${credential()}` : undefined;
    let activePats = authTest ? [pat, secondPat] : [pat];
    const pats = createPatStore(() => activePats);
    cleanup.push(() => pats.close());
    await pats.refresh();
    const auth = authTest ? {
      secondPat,
      async revokeFirstPat() {
        activePats = [secondPat];
        await pats.refresh();
      },
    } : {};
    let tls, profile, ca;
    if (helmDirectory) {
      ca = join(dir, 'fixture-ca.pem');
      const pemKey = join(dir, 'fixture-key.pem');
      await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
        '-subj', '/CN=Podcast Journey Fixture', '-addext', 'subjectAltName=IP:127.0.0.1',
        '-keyout', pemKey, '-out', ca], { timeout: 10000, signal });
      tls = { key: await readFile(pemKey), cert: await readFile(ca) };
      profile = join(dir, 'noc.profile');
    }
    const online = { browser: true, ios: true };
    const options = { hub, pats, port: 0, localPort: 0,
      helmDirectory: authTest ? await contextAssets(dir) : helmDirectory };
    let localListener, protectedListener;
    if (helmDirectory) {
      const { syntheticHub } = await import('../../refAInery-helm/scripts/synthetic-hub.mjs');
      const peers = await withSiblingDeps(() => syntheticHub({ noc: resolve(root, '../refAInery-noc'), directory: dir, browser: true }));
      cleanup.push(peers.close);
      const forClient = client => ({ ...peers.hub, onRecDisconnect: hub.onRecDisconnect,
        callModule: (role, ...args) => role !== 'rec' ? peers.hub.callModule(role, ...args) :
          online[client] ? hub.callModule(role, ...args) : { status: 503 },
      });
      // Keep NOC's normal auth and Host/Origin checks. Give the two live
      // transports their own gates without a second application or proxy.
      const pair = await listenForWebListeners({ ...options, hub: forClient('browser') });
      cleanup.push(pair.close);
      await pair.web.close(); // The pair factory always opens a protected port.
      localListener = pair.local;
      protectedListener = await listenForWeb({ ...options, hub: forClient('ios'), tls });
      cleanup.push(protectedListener.close);
    } else {
      const pair = await listenForWebListeners(options);
      cleanup.push(pair.close);
      ({ local: localListener, web: protectedListener } = pair);
    }
    const local = `http://127.0.0.1:${localListener.port}`;
    const remote = `${tls ? 'https' : 'http'}://127.0.0.1:${protectedListener.port}`;
    if (profile) await writeFile(profile, `${remote}\n${pat}\n`, { ...privateFile, flag: 'wx' });

    async function rows() {
      const records = new Map();
      let cursor = '', more = true;
      for (let i = 0; more && i < 20; i++) {
        rec.check();
        const reply = await hub.callModule('rec', 'rec.sync', { cursor });
        if (!reply.result) throw Error('REC projection unavailable');
        ({ cursor, more } = reply.result);
        for (const row of reply.result.rows) records.set(row.id, row);
      }
      assert.equal(more, false, 'fixture projection exceeds its page bound');
      return [...records.values()];
    }
    async function poll() {
      rec.wake();
      // An active fixture source confirms completion through the actual REC
      // projection. An inactive one has no poll to commit.
      await delay(100);
    }
    const recFiles = () => readdir(audio);
    const hasRecCopy = async item => (await recFiles()).some(name => name.startsWith(`${item.id}.${item.audioRef}.`) && name.endsWith('.audio'));
    return {
      dir, local, remote, pat, profile, ca, close, now, at, poll, recFiles, hasRecCopy, ...auth,
      recording: publisher.recording, audioRequests: publisher.audioRequests, feedReplies: publisher.feedReplies,
      async subscribe(collection, active = true) {
        assert.ok(Object.hasOwn(names, collection));
        if (active) await at(now() + 1000);
        const target = now();
        await atomicFile(join(cfg, names[collection]), active ? opml : empty);
        await poll();
        await until(`${collection} ${active ? 'initialization' : 'unsubscribe'}`, async () => {
          const source = (await rows()).find(row => row.type === 'source');
          return source?.[`${collection}Active`] === active && (!active || source.success >= target);
        });
      },
      async publish(keys) {
        publisher.publish(keys);
        await at(now() + 60_000);
        const target = now();
        await poll();
        await until('publisher ingestion', async () => (await rows()).find(row => row.type === 'source')?.success >= target);
      },
      setOnline(next, client) {
        for (const name of client ? [client] : Object.keys(online)) online[name] = next;
      },
      async setWallOffset(offset) {
        assert.ok(wall && Number.isSafeInteger(offset));
        value = offset;
        await writeClock();
      },
      async inspect() {
        const projection = await rows();
        return { online, now: now(), traffic: publisher.traffic(), files: await recFiles(),
          config: projection.find(row => row.type === 'config'), sources: projection.filter(row => row.type === 'source'),
          episodes: projection.filter(row => row.type === 'item' && !row.title.startsWith('Archive ')) };
      },
      waitForRemoval: item => until('REC audio eviction', async () => !(await recFiles()).some(name => name.startsWith(`${item.id}.${item.audioRef}.`))),
      waitForAudio: (item, status) => until(`audio HTTP ${status} for ${item.title}`, async () => {
        const query = { id: item.id, ref: item.audioRef, offset: 0, length: 1, version: '' };
        return (await request(local, 'audio', { query })).status === status;
      }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
