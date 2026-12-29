import assert from 'node:assert/strict';

const args = process.argv.slice(2);
if (args[0] === '--serve') {
  await (await import('./podcast-journey-serve.mjs')).serve(args.slice(1));
} else {
  assert.equal(args.length, 0, 'Usage: node tests/podcast-journey.mjs [--serve ...]');
  const { default: test } = await import('node:test');
  const { startJourney, DAY } = await import('./podcast-journey-stack.mjs');
  const { projections } = await import('./podcast-journey-client.mjs');

  // @relation(RF-SYST-REC-POD-001, scope=line, role=Test)
  test('RF-SYST-REC-POD-001: shared initialization, offline completion, expiry and history', { timeout: 60000 }, async t => {
    const stack = await startJourney({ archive: 500, signal: t.signal });
    t.after(stack.close);
    const [browser, native] = await projections(stack);
    const sync = () => Promise.all([browser.sync(), native.sync()]);
    await stack.subscribe('podcast');
    await sync();
    for (const client of [browser, native]) {
      assert.ok(client.pages > 1, 'a 500-item snapshot must be paged');
      assert.equal(client.items.length, 500);
      assert.ok(client.items.every(e => e.read && !e.eligible && !e.listenedAt && !e.expiresAt));
      assert.equal(client.source.newsActive, false);
    }
    assert.equal(stack.audioRequests(), 0);
    assert.deepEqual(await stack.recFiles(), []);

    await stack.publish(['dawn']);
    await sync();
    const dawn = browser.episode('Dawn Dispatch');
    assert.equal(dawn.read, false);
    await Promise.all([browser.acquire(dawn), native.acquire(dawn)]);
    assert.equal(stack.audioRequests('dawn'), 1, 'two clients reuse the REC download');
    assert.notEqual(browser.cacheFile(dawn), native.cacheFile(dawn));

    const unchanged = stack.feedReplies(304);
    await stack.subscribe('news');
    await sync();
    assert.equal(stack.feedReplies(304), unchanged + 1, 'adding News uses the unchanged feed baseline');
    for (const client of [browser, native]) {
      assert.equal(client.source.newsActive, true);
      assert.equal(client.source.podcastActive, true);
      assert.deepEqual(client.items.filter(e => !e.read), []);
      const row = client.episode(dawn.title);
      assert.equal(row.expiresAt, 0);
      assert.equal(row.listenedAt, 0);
      assert.equal(await client.hasCopy(row), false);
    }
    assert.equal(stack.audioRequests(), 1, 'initialization never queues backlog audio');

    await stack.publish(['dawn', 'bridge']);
    await sync();
    const bridge = browser.episode('Bridge Report');
    assert.equal(bridge.read, false);
    assert.equal(bridge.eligible, true);
    assert.ok(!JSON.stringify(bridge).includes('/audio/'), 'projection does not disclose the enclosure');
    const notes = await browser.notes(bridge);
    assert.match(notes, /Bridge Report/);
    assert.match(notes, /京都/);
    assert.equal((await native.item(bridge.id)).read, false, 'notes were not a read action');
    assert.equal((await native.item(bridge.id)).listenedAt, 0);
    await Promise.all([browser.acquire(bridge), native.acquire(bridge)]);
    const initialRequests = stack.audioRequests('bridge');

    browser.online = false;
    await stack.publish(['dawn', 'bridge', 'missing']);
    await native.sync();
    const missing = native.episode('Lost Signal');
    assert.equal(browser.itemRow(missing.id), undefined, 'offline projection has not seen the new item');
    await stack.waitForAudio(missing, 404);
    assert.equal(await browser.notes(bridge), notes);
    assert.equal(await browser.play(bridge), 0);
    assert.equal(await browser.play(missing), null, 'different item is an offline miss, not cached');
    const completion = await browser.end();
    assert.equal((await native.item(bridge.id)).read, false, 'no receipt or read before reconnect');
    await native.call('receipt', { operationId: completion.operationId }, undefined, 404);
    assert.equal(stack.audioRequests('bridge'), initialRequests, 'offline playback consumed only device bytes');
    browser.online = true;
    const lostAck = await browser.flush({ loseReply: true });
    assert.equal(browser.pending, completion);
    assert.deepEqual(await native.call('receipt', { operationId: completion.operationId }), lostAck);
    assert.deepEqual(await browser.flush(), lostAck, 'look up the original receipt on uncertain delivery');
    await sync();
    assert.equal(browser.episode(missing.title).id, missing.id, 'delta sync catches the missed item');
    let finished = native.episode(bridge.title);
    assert.deepEqual([finished.read, finished.positionMs, finished.readAt, finished.completedAt], [true, 0, stack.now(), stack.now()]);
    assert.equal(finished.expiresAt, finished.readAt + DAY);
    for (const client of [browser, native]) {
      assert.ok(client.inCollection('news', finished.id) && client.inCollection('podcast', finished.id));
      assert.equal(client.episode(bridge.title).read, true, 'shared News read / Podcasts played flag');
    }
    await stack.publish(['dawn', 'missing']); // Rotate the entry, not the underlying file.
    await sync();
    assert.equal(await native.notes(finished), notes);
    await stack.at(finished.expiresAt - 1);
    await sync();
    assert.ok(await stack.hasRecCopy(finished));
    for (const client of [browser, native]) assert.ok(await client.hasCopy(finished));
    await stack.at(finished.expiresAt);
    await stack.waitForAudio(finished, 404);
    await stack.waitForRemoval(finished);
    await sync();
    for (const client of [browser, native]) assert.equal(await client.hasCopy(finished), false);
    assert.equal(stack.audioRequests('bridge'), initialRequests, 'expiry does not automatically re-fetch read audio');

    const fresh = (await projections(stack, 'fresh'))[1];
    await fresh.sync();
    assert.equal(await fresh.notes(fresh.episode(bridge.title)), notes);
    assert.equal(fresh.episode(bridge.title).completedAt, finished.completedAt);
    assert.ok(await fresh.replay(finished));
    await stack.waitForRemoval(finished);
    assert.equal(stack.audioRequests('bridge'), initialRequests + 1);
    assert.deepEqual(await fresh.item(finished.id), finished, 'explicit replay/release does not mutate read or expiry');

    await browser.read(finished, false);
    await sync();
    finished = browser.episode(bridge.title);
    assert.deepEqual([finished.read, finished.eligible, finished.expiresAt], [false, true, 0]);
    assert.deepEqual(await native.call('podcast', {}, completion), lostAck, 'old completion retry cannot mark unread episode read');
    assert.equal((await browser.item(finished.id)).read, false);
    await Promise.all([browser.acquire(finished), native.acquire(finished)]);
    assert.equal(stack.audioRequests('bridge'), initialRequests + 2);
    await browser.read(missing, true);
    await native.read(missing, false);
    await sync();
    assert.equal(native.episode(missing.title).eligible, true);
    await stack.waitForAudio(missing, 404);
    assert.equal(await native.hasCopy(missing), false);

    await stack.subscribe('podcast', false);
    await stack.waitForRemoval(finished);
    await sync();
    for (const client of [browser, native]) {
      assert.equal(client.source.podcastActive, false);
      assert.equal(client.source.newsActive, true);
      assert.equal(await client.hasCopy(finished), false);
    }
    await stack.subscribe('news', false);
    const polls = stack.feedReplies();
    await stack.at(stack.now() + DAY);
    await stack.poll();
    assert.equal(stack.feedReplies(), polls, 'a fully unsubscribed source is no longer polled');
    const newProfile = (await projections(stack, 'after-unsubscribe'))[0];
    await newProfile.sync();
    const history = newProfile.episode(bridge.title);
    assert.ok(newProfile.source.newsKnown && newProfile.source.podcastKnown && !newProfile.source.active);
    assert.equal(history.completedAt, finished.completedAt);
    assert.equal(await newProfile.notes(history), notes);
  });

  // @relation(RF-SYST-HELM-POD-001, scope=line, role=Test)
  test('RF-SYST-HELM-POD-001: pause and resume both ways, finish in order and stop on a miss', { timeout: 60000 }, async t => {
    const stack = await startJourney({ signal: t.signal });
    t.after(stack.close);
    const [browser, native] = await projections(stack);
    const sync = () => Promise.all([browser.sync(), native.sync()]);
    await stack.subscribe('podcast');
    await stack.subscribe('news');
    await stack.publish(['dawn', 'bridge']);
    await sync();
    const dawn = browser.episode('Dawn Dispatch'), bridge = browser.episode('Bridge Report');
    for (const item of [dawn, bridge]) await Promise.all([browser.acquire(item), native.acquire(item)]);
    assert.deepEqual(native.upNext, [dawn.id, bridge.id]);
    // Deliberately reverse legacy ordinals. Neither client uses them for Up Next.
    await browser.enqueue(bridge);
    await browser.enqueue(dawn);
    await native.call('podcast', {}, native.queueIntent(dawn), 409);
    await sync();
    assert.deepEqual(native.upNext, [dawn.id, bridge.id]);
    assert.equal(await browser.play(dawn), 0);
    await browser.pause(12000);
    assert.equal((await browser.item(dawn.id)).read, false);
    await native.sync();
    assert.equal(native.playing, null, 'sync does not start playback');
    assert.equal(await native.playFromList(dawn), 0, 'short episodes start from zero on another device');
    await stack.publish(['dawn', 'bridge', 'long', 'missing']);
    await sync();
    const long = native.episode('Long Crossing'), missing = native.episode('Lost Signal');
    await Promise.all([browser.acquire(long), native.acquire(long)]);
    assert.equal(await native.endAndAdvance(), 0);
    assert.deepEqual(native.upNext, [bridge.id, long.id, missing.id]);
    assert.equal(native.playing.id, bridge.id);
    assert.equal(await native.endAndAdvance(), null);
    assert.equal(native.playing, null);
    await sync();
    assert.deepEqual(browser.upNext, [long.id, missing.id]);
    assert.equal(browser.items.filter(e => !e.read).length, 2);

    assert.equal(await native.play(long), 0);
    await native.pause(145000);
    await browser.sync();
    assert.equal(await browser.play(long), 145000);
    browser.online = false;
    const checkpoint = await browser.pause(122000); // Offline backward seek.
    assert.equal((await native.item(long.id)).positionMs, 145000);
    browser.online = true;
    assert.equal((await browser.flush()).operationId, checkpoint.operationId);
    await native.sync();
    assert.equal(await native.playFromList(long), 122000);
    await stack.waitForAudio(missing, 404);
    assert.equal(await native.endAndAdvance(), null, 'unavailable next item must not falsely finish');
    assert.deepEqual(native.upNext, [missing.id]);
    await sync();
    assert.equal(browser.episode(missing.title).read, false);
    assert.equal(browser.episode(missing.title).completedAt, 0);
    assert.equal(browser.episode(missing.title).listenedAt, 0);
    assert.deepEqual(browser.upNext, [missing.id]);
    assert.deepEqual(native.upNext, browser.upNext);
    assert.equal(browser.items.filter(e => !e.read).length, 1);
    for (const e of [dawn, bridge, long]) {
      assert.ok(browser.inCollection('news', e.id) && browser.inCollection('podcast', e.id));
      assert.deepEqual([browser.itemRow(e.id).read, browser.itemRow(e.id).positionMs], [true, 0]);
    }
  });
}
