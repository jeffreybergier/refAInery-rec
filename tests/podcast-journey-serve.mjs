import { chmod, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { DAY, startJourney } from './podcast-journey-stack.mjs';
import { playable } from './podcast-journey-publisher.mjs';

async function controlSocket(stack) {
  const path = join(stack.dir, 'control.sock');
  let pending = Promise.resolve();
  const badInput = message => Object.assign(new Error(message), { status: 400 });
  const availability = (query, online) => {
    const client = query.get('client');
    if (query.size && (query.size !== 1 || !['browser', 'ios'].includes(client))) throw badInput('Expected client=browser or client=ios');
    stack.setOnline(online, client);
  };
  const routes = new Map([
    ['GET /inspect', () => stack.inspect()],
    ['POST /offline', query => availability(query, false)],
    ['POST /online', query => availability(query, true)],
    ['POST /expire', async () => {
      const { episodes } = await stack.inspect();
      const expiry = Math.max(0, ...episodes.map(e => e.expiresAt));
      if (expiry > stack.now()) await stack.at(expiry + 1000);
      // Only copies past retention qualify; a live playback pin can persist.
    }],
    ['POST /clock', query => {
      const raw = query.get('offsetMs');
      if (!/^-?\d+$/.test(raw ?? '') || query.size !== 1 || Math.abs(Number(raw)) > 2 * DAY) {
        throw badInput('Expected offsetMs up to ±172800000');
      }
      return stack.setWallOffset(Number(raw));
    }],
    ['POST /rotate', () => stack.publish(['dawn', 'long', 'missing'])],
    ['POST /unsubscribe-podcast', () => stack.subscribe('podcast', false)],
    ['POST /unsubscribe-news', () => stack.subscribe('news', false)],
  ]);
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    const send = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(`${JSON.stringify(value)}\n`);
    let url;
    try { url = new URL(req.url, 'http://fixture.invalid'); }
    catch { send(400, { error: 'Invalid control path' }); return; }
    const action = routes.get(`${req.method} ${url.pathname}`);
    if (!action) { send(404, { error: 'Unknown fixture control' }); return; }
    // Serialize advancing the clock, config reloads, and projections on this
    // private socket. No auth material is ever returned here.
    pending = pending.then(async () => {
      try { send(200, await action(url.searchParams) ?? { ok: true }); }
      catch (error) { send(error.status ?? 500, { error: error.status === 400 ? error.message : 'Fixture control failed' }); }
    });
  });
  server.listen(path);
  await once(server, 'listening');
  const close = async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await pending;
  };
  try { await chmod(path, 0o600); }
  catch (error) { await close(); throw error; }
  return { path, close };
}

export async function serve(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--wasm' || !args[1])) {
    throw Error('Usage: node tests/podcast-journey.mjs --serve [--wasm DIRECTORY]');
  }
  const helmDirectory = args.length ? resolve(args[1]) : resolve(import.meta.dirname, '../../refAInery-helm/build/wasm-preview');
  const wasm = await stat(join(helmDirectory, 'helm.wasm')).catch(() => null);
  if (!wasm?.isFile()) throw Error('Connected HELM bundle missing; build it in the sibling HELM worktree and pass --wasm DIRECTORY');
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, shutdown);
  let stack, control;
  try {
    stack = await startJourney({ archive: 2, wall: true, helmDirectory, signal: stop.signal });
    await stack.subscribe('podcast');
    await stack.subscribe('news');
    await stack.publish([...playable, 'missing']);
    for (const title of ['Dawn Dispatch', 'Bridge Report', 'Long Crossing']) {
      const item = (await stack.inspect()).episodes.find(row => row.title === title);
      await stack.waitForAudio(item, 200);
    }
    // Put natural playback timestamps back into the device wall-clock domain.
    await stack.setWallOffset(0);
    stop.signal.throwIfAborted();
    control = await controlSocket(stack);
    console.log(`Podcast journey fixture ready\nBrowser: ${stack.local}/\nProtected: ${stack.remote}/\n` +
      `iOS profile (private): ${stack.profile}\nFixture CA: ${stack.ca}\nControl socket: ${control.path}`);
    if (!stop.signal.aborted) await once(stop.signal, 'abort');
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    try { await control?.close(); }
    finally {
      try { await stack?.close(); }
      finally { for (const name of ['SIGINT', 'SIGTERM']) process.off(name, shutdown); }
    }
  }
}
