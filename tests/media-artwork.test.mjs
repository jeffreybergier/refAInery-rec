import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Library } from '../source/library.mjs';
import { createYouTubeCatalog, migrate } from '../source/youtube-catalog.mjs';
import { createMediaDispatch } from '../source/media-dispatch.mjs';
import { createArtwork } from '../source/media-artwork.mjs';
import { ProviderError } from '../source/youtube-provider.mjs';

const minute = 60_000;
const image = { mime: 'image/png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64') };
const video = { occurrenceKey: 'p:1', videoKey: 'Synthetic_A', availability: 'available' };

async function fixture(t, entries = [video]) {
  const artworkRoot = await mkdtemp(join(tmpdir(), 'rec-artwork-'));
  const list = { key: 'watch-later', entries };
  let db, ctx, catalog, art, dispatch, clock = 0;
  const calls = [];
  const provider = {
    status: async () => ({ block: null }),
    discover: async ({ onStart }) => { onStart(); return { playlists: [list] }; },
    result: () => { throw new ProviderError('artwork_missing'); },
    artwork(target) { calls.push(clock / minute); return this.result(target); },
  };
  async function open() {
    db = new Library(join(artworkRoot, 'db'));
    ctx = db.mediaContext(() => clock);
    db.migrateMedia('catalog', migrate);
    catalog = createYouTubeCatalog(ctx, { provider });
    catalog.recover();
    art = createArtwork(ctx, { provider, catalog, artworkRoot });
    await art.recover();
    dispatch = createMediaDispatch({ ctx, catalog, artworkRoot, library: { usage: () => ({ completedBytes: 0, incompleteBytes: 0 }) } });
  }
  t.after(async () => { db.close(); await rm(artworkRoot, { recursive: true, force: true }); });
  await open(); await catalog.step();
  return {
    provider, calls, list, artworkRoot, get ctx() { return ctx; },
    restart: async () => { db.close(); await open(); },
    step: (at, signal) => { clock = at * minute; return art.step({ signal }); },
    refresh: async () => {
      // Put a scheduled slot at the current artwork test time.
      ctx.db.prepare('UPDATE yt_sync SET nextSlot=?').run(clock);
      await catalog.step();
    },
    page: (cursor = null) => dispatch('rec.catalog', { cursor }),
    read: id => dispatch('rec.artwork', { id }),
    async published(type = 'video') { return (await this.page()).rows.find(row => row.type === type).artworkId; },
  };
}

// @relation(RF-SWT-MEDIA-REC-006, RF-SWT-MEDIA-REC-025, scope=range_start, role=Test)
test('four image failures permanently retire only that identity across refresh and restart', async t => {
  const f = await fixture(t);
  assert.equal(await f.published(), null);
  await f.step(0); await f.step(4); await f.restart(); await f.refresh();
  await f.step(5); await f.step(14);
  f.provider.result = () => { throw new ProviderError('invalid_output'); };
  await f.step(15); await f.step(29); await f.step(30);
  await f.restart(); await f.refresh(); await f.step(10000);
  assert.deepEqual(f.calls, [0, 5, 15, 30]);
  const failed = f.ctx.db.prepare('SELECT * FROM yt_artwork').get();
  assert.equal(failed.failures, 4);
  assert.equal(failed.reason, 'invalid_output');
  assert.equal(failed.failedAt, 30 * minute);
  assert.equal(await f.published(), null);
  assert.deepEqual(await f.read(`rca_${failed.id}`), { error: 'not_found' });
  f.list.entries = [{ ...video, artworkKey: 'replacement' }];
  f.provider.result = () => image;
  await f.refresh(); await f.step(10001);
  assert.match(await f.published(), /^rca_/);
  assert.equal(f.calls.length, 5);
});

test('provider and transport failures preserve the image budget and respect throttling', async t => {
  const f = await fixture(t);
  await f.step(0);
  let at = 5;
  for (const code of ['network', 'unavailable', 'auth_expired', 'no_space', 'throttled']) {
    f.provider.result = () => { throw new ProviderError(code, { retryAt: code === 'throttled' ? (at + 30) * minute : null }); };
    await f.step(at); await f.step(at);
    if (code === 'throttled') await f.step(at + 29);
    at += 30;
  }
  assert.deepEqual(f.calls, [0, 5, 35, 65, 95, 125]);
  const abort = new AbortController();
  f.provider.result = () => { abort.abort(); return image; };
  await f.step(at, abort.signal);
  assert.equal(await f.published(), null);
  f.provider.result = () => { throw new ProviderError('artwork_missing'); };
  await f.step(at); await f.step(at + 9);
  f.provider.result = () => image;
  await f.step(at + 10);
  assert.deepEqual(f.calls.slice(6), [at, at, at + 10]);
  assert.match(await f.published(), /^rca_/);
});

test('a due retry is not starved behind fresh artwork and a local cache error does not spend it', async t => {
  const f = await fixture(t);
  await f.step(0);
  f.list.artworkKey = 'fresh'; await f.refresh();
  const { id } = f.ctx.db.prepare('SELECT id FROM yt_artwork WHERE failures=1').get();
  const file = join(f.artworkRoot, id);
  await symlink('missing', file);
  await f.step(5);
  assert.deepEqual(f.calls, [0]);
  assert.equal(f.ctx.db.prepare('SELECT failures FROM yt_artwork WHERE id=?').get(id).failures, 1);
  await rm(file);
  f.provider.result = () => image;
  await f.step(10);
  assert.equal(await f.published(), `rca_${id}`);
  assert.equal(await f.published('playlist'), null);
});

test('shared outage pauses other artwork; revoked in-flight playlist art cannot publish', async t => {
  const f = await fixture(t, []);
  f.list.artworkKey = 'first'; await f.refresh();
  f.provider.result = async () => {
    f.list.artworkKey = 'second'; await f.refresh();
    return image;
  };
  await f.step(0);
  assert.equal(await f.published('playlist'), null);
  f.list.entries = [video]; await f.refresh();
  f.provider.result = () => { throw new ProviderError('network'); };
  await f.step(1); await f.step(1);
  assert.deepEqual(f.calls, [0, 1]);
  f.provider.result = () => image;
  await f.step(10); await f.step(11);
  assert.match(await f.published('playlist'), /^rca_/);
  assert.match(await f.published(), /^rca_/);
});

test('legacy projections are reconciled against disk without fetching good files or changing an open snapshot', async t => {
  const f = await fixture(t, [video, { ...video, videoKey: 'Synthetic_B', occurrenceKey: 'p:2' }]);
  const { db, atomic, project } = f.ctx;
  const [good, missing] = db.prepare('SELECT record FROM yt_videos ORDER BY id').all().map(row => JSON.parse(row.record));
  await writeFile(join(f.artworkRoot, good.artworkId), image.bytes);
  atomic(() => {
    db.exec('DROP TABLE yt_artwork'); // pre-upgrade schema
    for (const row of [good, missing]) project('video', row.id, row);
    for (let i = 1; i <= 62; i++) {
      const id = i.toString(16).padStart(64, '0');
      project('playlist', id, { id, kind: 'playlist', title: null, artworkId: null, entryCount: 0 });
    }
  });
  await f.restart();
  const before = await f.page();
  assert.ok(before.next);
  const ids = async cursor => (await f.page(cursor)).rows.filter(r => r.type === 'video').map(r => r.artworkId);
  const old = [`rca_${good.artworkId}`, null];
  assert.deepEqual(await ids(before.next), old);
  f.provider.result = () => image;
  await f.step(0); await f.step(1);
  assert.deepEqual(f.calls, [0]);
  assert.deepEqual(await ids(before.next), old);
  assert.deepEqual(await ids((await f.page()).next), [old[0], `rca_${missing.artworkId}`]);
});
// @relation(RF-SWT-MEDIA-REC-006, RF-SWT-MEDIA-REC-025, scope=range_end)
