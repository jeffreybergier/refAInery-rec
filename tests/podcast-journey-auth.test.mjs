import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { startJourney, until } from './podcast-journey-stack.mjs';

function client(label, base, pat) {
  let scope;
  async function call(path, { query, body, headers = {}, status = 200, check = '' } = {}) {
    const url = new URL(`/api/${path}`, base);
    if (query) url.search = new URLSearchParams(query);
    const requestHeaders = new Headers({ Origin: base });
    if (pat) requestHeaders.set('Authorization', `Bearer ${pat}`);
    if (scope) requestHeaders.set('X-RefAInery-Cache-Scope', scope);
    if (body) {
      requestHeaders.set('Content-Type', 'application/json');
      requestHeaders.set('X-RefAInery-Request', path.replace('/', '-'));
    }
    for (const [key, value] of Object.entries(headers)) {
      if (value === null) requestHeaders.delete(key);
      else requestHeaders.set(key, value);
    }
    const reply = await fetch(url, { headers: requestHeaders, method: body ? 'POST' : 'GET',
      body: JSON.stringify(body), signal: AbortSignal.timeout(7000), redirect: 'error' });
    assert.equal(reply.status, status, `${label}: ${path} ${check}`);
    if (status === 200) return reply.json();
    await reply.arrayBuffer();
  }
  return {
    label, call,
    async context() {
      const value = await call('context', { headers: { 'X-RefAInery-Cache-Scope': null } });
      assert.deepEqual(Object.keys(value), ['cacheScope'], `${label}: context fields`);
      assert.ok(typeof value.cacheScope === 'string' && /^[a-f0-9]{64}$/.test(value.cacheScope), `${label}: cache scope format`);
      if (scope) assert.ok(value.cacheScope === scope, `${label}: cache scope changed`);
      return scope = value.cacheScope;
    },
  };
}

const range = item => ({ id: item.id, ref: item.audioRef, offset: 0, length: 4096, version: '' });
const lookup = (who, operationId, status = 200) => who.call('rec/receipt', { query: { operationId }, status });
const mutate = (who, body, options) => who.call('rec/podcast', { body, ...options });

async function playback(who, item) {
  const { id, ref, ...chunk } = range(item);
  const session = randomUUID();
  try {
    return await until(`${who.label}: playback chunk`, async () => {
      const reply = await who.call('rec/play', { body: { id, ref, ...chunk, session } });
      return reply.pending ? null : reply;
    });
  } finally {
    assert.deepEqual(await who.call('rec/play', { body: { id, ref, session, release: true } }),
      { id, ref, session, released: true });
  }
}

async function rejectProtected(who, audio, replay, operation, receiptId) {
  await who.call('context', { headers: { 'X-RefAInery-Cache-Scope': null }, status: 401 });
  await who.call('rec/sync', { status: 401 });
  await who.call('rec/audio', { query: range(audio), status: 401 });
  await who.call('rec/play', { body: { ...range(replay), session: randomUUID() }, status: 401 });
  await mutate(who, operation, { status: 401 });
  await lookup(who, receiptId, 401);
}

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('podcast access is equal across both PATs and loopback, with isolated scopes and revocation', { timeout: 30000 }, async t => {
  const stack = await startJourney({ archive: 1, authTest: true, signal: t.signal });
  t.after(stack.close);
  const first = client('first PAT', stack.remote, stack.pat);
  const second = client('second PAT', stack.remote, stack.secondPat);
  const local = client('dedicated loopback', stack.local);
  const clients = [first, second, local];
  assert.notEqual(stack.local, stack.remote);
  const scopes = await Promise.all(clients.map(who => who.context()));
  assert.equal(new Set(scopes).size, 3, 'each PAT and the loopback listener have distinct cache scopes');

  await stack.subscribe('podcast');
  await stack.publish(['dawn']);
  const sync = who => who.call('rec/sync');
  const snapshot = await sync(local);
  const dawn = snapshot.rows.find(row => row.title === 'Dawn Dispatch');
  const archive = snapshot.rows.find(row => row.title === 'Archive 001');
  assert.ok(dawn && !dawn.read && archive?.read);
  const download = who => who.call('rec/audio', { query: range(dawn) });
  await until('retained Dawn Dispatch audio', async () => !(await download(local)).pending);

  const item = who => who.call('rec/item', { query: { id: dawn.id } });
  const checkpoint = positionMs => ({ id: dawn.id, operationId: randomUUID(), action: 'checkpoint', positionMs });
  const complete = () => ({ id: dawn.id, operationId: randomUUID(), action: 'complete' });
  const bytes = stack.recording(dawn.title).bytes.subarray(0, range(dawn).length);
  async function commit(who, operation) {
    const receipt = await mutate(who, operation);
    assert.deepEqual([receipt.accepted, receipt.id, receipt.operationId, receipt.action],
      [true, dawn.id, operation.operationId, operation.action]);
    assert.deepEqual(await lookup(who, operation.operationId), receipt);
    assert.deepEqual(await lookup(local, operation.operationId), receipt);
    const saved = await item(local);
    assert.equal(saved.positionMs, 0, `${who.label}: short episode has no bookmark`);
    assert.ok(saved.listenedAt, `${who.label}: listening history still shared`);
    return receipt;
  }

  for (const [i, who] of clients.entries()) {
    assert.deepEqual(await sync(who), await sync(local));
    const audio = await download(who);
    assert.ok(Buffer.from(audio.data, 'base64').equals(bytes), `${who.label}: audio bytes`);
    assert.deepEqual(await playback(who, dawn), audio);
    await commit(who, checkpoint((i + 1) * 1000));
  }
  const enqueue = { id: dawn.id, operationId: randomUUID(), action: 'enqueue',
    queueVersion: (await sync(local)).rows.find(row => row.type === 'config').queueVersion };
  const queued = await mutate(first, enqueue);
  assert.equal(queued.accepted, true);
  assert.equal((await item(local)).queueIndex, 1);

  const before = await sync(local);
  assert.equal(stack.audioRequests('archive-0'), 0, 'archived audio has not been acquired');
  const rejected = [];
  for (const [i, who] of clients.entries()) {
    await who.context();
    const guards = [];
    for (const scope of scopes.filter((_, j) => j !== i)) {
      const headers = { 'X-RefAInery-Cache-Scope': scope };
      await who.call('rec/audio', { query: range(dawn), headers, status: 401, check: 'foreign cache scope' });
      guards.push(['foreign cache scope', headers, 401]);
    }
    guards.push(['cross-origin', { Origin: 'https://other.invalid' }, 403],
      ['missing Origin', { Origin: null }, 403],
      ['wrong intent', { 'X-RefAInery-Request': 'rec-read' }, 403],
      ['missing intent', { 'X-RefAInery-Request': null }, 403]);
    for (const [check, headers, status] of guards) {
      const operation = complete();
      rejected.push(operation);
      await mutate(who, operation, { check, headers, status });
      await who.call('rec/play', { body: { ...range(archive), session: randomUUID() }, check, headers, status });
    }
  }
  const unknown = `rfn_${randomBytes(32).toString('hex')}`;
  for (const who of [client('absent PAT', stack.remote), client('unrecognized PAT', stack.remote, unknown)]) {
    const operation = complete();
    rejected.push(operation);
    await rejectProtected(who, dawn, archive, operation, enqueue.operationId);
  }
  await stack.revokeFirstPat();
  const revoked = complete();
  rejected.push(revoked);
  await rejectProtected(first, dawn, archive, revoked, enqueue.operationId);
  await mutate(first, enqueue, { status: 401, check: 'retry of a previously accepted operation' });

  assert.deepEqual(await sync(second), before, 'rejected requests do not change REC state or its cursor');
  assert.deepEqual(await sync(local), before);
  assert.equal(stack.audioRequests('archive-0'), 0, 'rejected playback does not reach the publisher');
  assert.equal(await stack.hasRecCopy(archive), false, 'no historical copy from rejected playback');
  for (const { operationId } of rejected) await lookup(second, operationId, 404);

  for (const [i, who] of [second, local].entries()) {
    await who.context();
    await commit(who, checkpoint((i + 4) * 1000));
    const saved = await sync(who);
    assert.deepEqual(await lookup(who, enqueue.operationId), queued);
    assert.deepEqual(await mutate(who, enqueue), queued, `${who.label}: retry returns the original receipt`);
    await who.call('rec/audio', { query: range(archive), status: 404 });
    const replayed = await playback(who, archive);
    assert.ok(Buffer.from(replayed.data, 'base64').equals(bytes), `${who.label}: historical replay bytes`);
    await stack.waitForRemoval(archive);
    assert.equal(stack.audioRequests('archive-0'), i + 1, 'one acquisition per authorized replay');
    assert.deepEqual(await sync(who), saved, 'operation retry and audio replay leave REC state unchanged');
  }
});
