import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request, until } from './podcast-journey-stack.mjs';

// Deliberately synthetic: no iOS, browser, HELM C player, SQLite/OPFS or audio
// device. The two isolated projections use real NOC wire data, separate
// cursors and disk files. Playback boundary events are driven by the tests.
class Projection {
  constructor({ base, pat, directory, now, recording }) {
    Object.assign(this, { base, pat, directory, now, recording });
  }
  rows = new Map();
  bodies = new Map();
  copies = new Map();
  cursor = '';
  pages = 0;
  online = true;
  pending = null;
  playing = null;

  raw(endpoint, query, body) {
    assert.ok(this.online, 'offline projection must not send requests');
    return request(this.base, endpoint, { query, body, pat: this.pat });
  }
  async call(endpoint, query, body, status = 200) {
    const reply = await this.raw(endpoint, query, body);
    assert.equal(reply.status, status, endpoint);
    return reply.value;
  }
  get items() { return [...this.rows.values()].filter(row => row.type === 'item'); }
  get source() { return [...this.rows.values()].find(row => row.type === 'source'); }
  get upNext() {
    return this.items.filter(row => !row.read && this.inCollection('podcast', row.id))
      .sort((a,b) => a.published - b.published || a.id.localeCompare(b.id)).map(row => row.id);
  }
  itemRow(id) { return this.rows.get(id); }
  item(id) { return this.call('item', { id }); }
  episode(title) {
    const row = this.items.find(row => row.title === title);
    assert.ok(row, `Missing episode: ${title}`);
    return row;
  }
  inCollection(collection, id) { return this.rows.get(this.itemRow(id).source)[`${collection}Active`]; }

  async sync() {
    assert.ok(this.online);
    let cursor = this.cursor, more = true;
    let staged = new Map(this.rows);
    for (let i = 0; more && i < 20; i++) {
      const page = await this.call('sync', cursor ? { cursor } : {});
      if (i === 0 && page.snapshot) staged = new Map();
      assert.equal(page.reset, false, 'fixture must not need a reset');
      for (const row of page.rows) staged.set(row.id, row);
      ({ cursor, more } = page);
      this.pages++;
    }
    assert.equal(more, false);
    this.rows = staged;
    this.cursor = cursor;
    for (const [id, ref] of this.copies) {
      const row = this.rows.get(id);
      const keep = row?.audioRef === ref && this.inCollection('podcast', id) && (row.eligible || row.expiresAt > this.now());
      if (!keep) {
        await rm(this.cacheFile({ id, audioRef: ref }));
        this.copies.delete(id);
      }
    }
  }

  async notes(item) {
    if (!this.bodies.has(item.ref) && this.online) {
      const { bodies: [body] } = await this.call('bodies', { refs: item.ref, format: 'doc-v1' });
      assert.equal(body.ref, item.ref);
      assert.equal(body.document.nextOffset, null);
      this.bodies.set(item.ref, body.document.markdown);
    }
    return this.bodies.get(item.ref);
  }
  cacheFile(item) { return join(this.directory, `${item.id}.${item.audioRef}.audio`); }
  async hasCopy(item) {
    try { return (await stat(this.cacheFile(item))).size > 0; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }

  async bytes(item, session) {
    const { id, audioRef: ref } = item, endpoint = session ? 'play' : 'audio';
    const chunks = [];
    let offset = 0, total, version = '';
    do {
      const args = { id, ref, offset, length: 64 * 1024, version };
      const get = () => session ? this.raw(endpoint, {}, { ...args, session }) : this.raw(endpoint, args);
      const reply = offset === 0 ? await until(`download for ${item.title}`, async () => {
        const response = await get();
        return (response.status === 503 || response.value.pending) ? null : response;
      }) : await get();
      if (session && offset === 0 && reply.status === 404) return null;
      assert.equal(reply.status, 200, endpoint);
      const chunk = reply.value;
      assert.deepEqual([chunk.id, chunk.ref, chunk.offset, chunk.mime], [id, ref, offset, item.audioMime]);
      if (!version) ({ total, version } = chunk);
      assert.equal(chunk.total, total);
      assert.equal(total, item.audioBytes);
      assert.equal(chunk.version, version);
      const data = Buffer.from(chunk.data, 'base64');
      assert.ok(data.length > 0 && data.length <= args.length);
      chunks.push(data);
      offset += data.length;
    } while (offset < total);
    assert.equal(offset, total);
    const bytes = Buffer.concat(chunks);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), version);
    assert.ok(bytes.equals(this.recording(item.title).bytes), `Mediated recording differs from publisher: ${item.title}`);
    return bytes;
  }
  async acquire(item) {
    const bytes = await this.bytes(item);
    await writeFile(this.cacheFile(item), bytes, { mode: 0o600 });
    this.copies.set(item.id, item.audioRef);
  }
  async replay(item) {
    const session = randomUUID();
    try { return await this.bytes(item, session); }
    finally { await this.call('play', {}, { id: item.id, ref: item.audioRef, session, release: true }); }
  }
  async play(item) {
    const cached = await this.hasCopy(item);
    if (!cached && !this.online) return null;
    assert.ok(!this.playing, 'only one session in this synthetic projection');
    if (cached) {
      const bytes = await readFile(this.cacheFile(item));
      assert.ok(bytes.equals(this.recording(item.title).bytes), 'playback starts from this device’s exact file');
    } else if (!await this.replay(item)) return null;
    this.playing = item;
    return this.itemRow(item.id).positionMs;
  }
  playFromList(item) {
    const playlist = this.upNext;
    const start = playlist.indexOf(item.id);
    assert.ok(start >= 0);
    this.remaining = playlist.slice(start + 1);
    return this.play(item);
  }
  pause(positionMs) { return this.playbackEvent('checkpoint', { positionMs }); }
  end() { return this.playbackEvent('complete', {}); }
  async endAndAdvance() {
    assert.ok(this.online, 'queue handoff needs the confirmed projection here');
    await this.end();
    const next = this.remaining.shift();
    return next ? this.play(this.itemRow(next)) : null;
  }
  async playbackEvent(action, extra) {
    assert.ok(this.playing, 'cannot emit a playback event without a playable session');
    assert.equal(this.pending, null);
    const intent = this.pending = { id: this.playing.id, operationId: randomUUID(), action, ...extra };
    this.playing = null;
    if (this.online) await this.flush();
    return intent;
  }
  async flush({ loseReply = false } = {}) {
    const intent = this.pending;
    assert.ok(intent);
    const lookup = await this.raw('receipt', { operationId: intent.operationId });
    assert.ok([200, 404].includes(lookup.status), 'only a definitive absence permits dispatch');
    const receipt = lookup.status === 404 ? await this.call('podcast', {}, intent) : lookup.value;
    if (!loseReply) {
      this.pending = null;
      await this.sync();
    }
    return receipt;
  }
  queueIntent(item) { return { operationId: randomUUID(), id: item.id, action: 'enqueue', queueVersion: this.rows.get('config').queueVersion }; }
  async enqueue(item) {
    await this.call('podcast', {}, this.queueIntent(item));
    await this.sync();
  }
  read(item, read) { return this.call('read', {}, { id: item.id, operationId: randomUUID(), read }); }
}

export async function projections(stack, name = 'clients') {
  return Promise.all([stack.local, stack.remote].map(async (base, i) => {
    const directory = join(stack.dir, `${name}-${i}`);
    await mkdir(directory, { mode: 0o700 });
    return new Projection({ base, pat: i ? stack.pat : undefined, directory, now: stack.now, recording: stack.recording });
  }));
}
