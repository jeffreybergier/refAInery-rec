import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import test from 'node:test';
import { createYouTubeProvider, migrate, ProviderError } from '../source/youtube-provider.mjs';
import { artworkURL, fetchRaster, rasterMime } from '../source/youtube-provider/artwork.mjs';
import { commands, systemRun } from '../source/youtube-provider/tools.mjs';
import { a, art, audio, b, empty, format, jar, lists, playlist, saved, sentinel } from './fixtures/youtube-provider/extractor.mjs';

const json = (io, payload) => io.onStdout(Buffer.from(JSON.stringify(payload)));
const stderr = (io, line) => io.onStderr(Buffer.from(`${line}\n`));
const ok = { exitCode: 0 };
const fail = { exitCode: 1 };
const isCode = (code) => (e) => e instanceof ProviderError && e.code === code && !e.message.includes(sentinel);
const deferred = () => Promise.withResolvers();
async function setup(t, runner) {
  const root = await mkdtemp(join(tmpdir(), 'rec-provider-test-'));
  const db = new DatabaseSync(':memory:');
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const atomic = (fn) => {
    db.exec('BEGIN');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  atomic(() => migrate(db, 0));
  migrate(db, 1);
  assert.throws(() => migrate(db, 2));
  const cookieFile = join(root, 'cookie.txt');
  await writeFile(cookieFile, jar(), { mode: 0o600 });
  const tempRoot = join(root, 'temp');
  const workDir = join(root, 'work');
  await mkdir(tempRoot, { mode: 0o700 });
  await mkdir(workDir, { mode: 0o700 });
  const time = { now: Date.UTC(2027, 0, 1) };
  const ctx = { db, atomic, now: () => time.now, project: () => assert.fail('provider does not project') };
  const calls = [];
  const run = async (exe, args, io) => {
    calls.push({ exe, args });
    if (exe === 'yt-dlp' && args.includes('--version')) return ok;
    return runner(exe, args, io);
  };
  const provider = () => createYouTubeProvider(ctx, { cookieFile, tempRoot, run });
  return { root, db, cookieFile, tempRoot, workDir, provider, time, calls };
}
function listId(args) {
  const url = new URL(args.at(-1));
  return url.searchParams.get('list') ?? 'playlists';
}

// @relation(RF-SWT-MEDIA-REC-003, RF-SWT-MEDIA-REC-005, RF-SWT-MEDIA-REC-006, RF-SWT-MEDIA-REC-008, RF-SWT-MEDIA-REC-009, RF-SWT-MEDIA-REC-022, scope=line, role=Test)
test('discovery is read-only, confirms each list once and preserves occurrence order and sparse metadata', async (t) => {
  const queried = [];
  let started = 0;
  const f = await setup(t, async (exe, args, io) => {
    assert.equal(started, 1);
    assert.equal(exe, 'yt-dlp');
    const id = listId(args);
    queried.push(id);
    for (const option of ['--ignore-config', '--no-plugin-dirs', '--no-mark-watched', '--flat-playlist', '--skip-download', '--no-remote-components', '--abort-on-error']) assert.ok(args.includes(option), option);
    for (const option of ['--retries', '--fragment-retries', '--extractor-retries', '--file-access-retries']) assert.equal(args[args.indexOf(option) + 1], '0');
    assert.ok(!args.includes('--cookies-from-browser'));
    for (const key of ['HTTP_PROXY', 'ALL_PROXY', 'PYTHONPATH', 'RECAINERY_TOKEN']) assert.equal(io.env[key], undefined);
    const copy = resolve(io.cwd, args[args.indexOf('--cookies') + 1]);
    assert.notEqual(copy, f.cookieFile);
    assert.equal((await stat(io.cwd)).mode & 0o777, 0o700);
    assert.equal((await stat(copy)).mode & 0o777, 0o600);
    if (id === 'playlists') {
      assert.equal(await readFile(copy, 'utf8'), jar());
      await writeFile(copy, jar('rewritten-in-private'));
    }
    json(io, playlist(id));
    return ok;
  });
  const { playlists } = await f.provider().discover({ onStart: () => { started++; } });
  assert.deepEqual(queried.toSorted(), ['playlists', saved, empty, 'WL', 'LL'].toSorted());
  assert.equal(playlists.length, 4);
  const entries = playlists.find(x => x.key === `playlist:${saved}`).entries;
  assert.deepEqual(entries.map(x => [x.videoKey, x.occurrenceKey, x.availability]), [
    [a, 'p:unique-1', 'available'], [null, 'f:unavailable:0', 'deleted'], [b, `f:${b}:0`, 'private'],
    [a, `f:${a}:1`, 'unknown'], [a, `f:${a}:2`, 'unknown'],
  ]);
  assert.deepEqual(entries[0], { occurrenceKey: 'p:unique-1', videoKey: a, title: 'First video', channel: 'Channel',
    durationMs: 2250, publishedAt: '2024-02-29', availability: 'available', artworkKey: `avatar:g:${art}` });
  assert.equal(entries[3].artworkKey, null);
  assert.equal(playlists.find(x => x.key === `playlist:${empty}`).entries.length, 0);
  assert.ok(playlists.some(x => x.key === 'watch-later'));
  assert.ok(playlists.some(x => x.key === 'liked-videos'));
  assert.equal(await readFile(f.cookieFile, 'utf8'), jar());
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-003, RF-SWT-MEDIA-REC-007, RF-SWT-MEDIA-REC-008, RF-SWT-MEDIA-REC-024, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('system yt-dlp resolves account URLs, checks terminal pages and observes Retry-After', async () => {
  const local = path => fileURLToPath(new URL(path, import.meta.url));
  execFileSync('/usr/bin/python3', ['-IB', local('./fixtures/youtube-provider/observer.py'),
    local('../source/youtube-provider/plugins/rec/yt_dlp_plugins/extractor/rec_observer.py')], { env: { LANG: 'C.UTF-8' } });
  await commands(systemRun, tmpdir(), Date.now).ready('yt-dlp');
});

// @relation(RF-SWT-MEDIA-REC-003, RF-SWT-MEDIA-REC-007, scope=line, role=Test)
test('late continuation or identity failure never returns partial or fake empty membership', async (t) => {
  let scenario = 'loop';
  const f = await setup(t, (_exe, args, io) => {
    const id = listId(args);
    if (id !== empty) json(io, playlist(id));
    else if (scenario === 'loop') {
      json(io, playlist(id));
      stderr(io, '[debug] Detected YouTube feed looping - assuming end of feed.');
    } else if (scenario === 'short') json(io, { ...playlist(id), playlist_count: 4 });
    else if (scenario === 'login') io.onStdout(Buffer.from('<html>Sign in</html>'));
    else json(io, playlist('other', []));
    return ok;
  });
  for (const [value, code] of [['loop', 'pagination'], ['short', 'pagination'], ['login', 'incomplete'], ['other', 'incomplete']]) {
    scenario = value;
    await assert.rejects(f.provider().discover({}), isCode(code));
  }
});

// @relation(RF-SWT-MEDIA-REC-022, RF-SWT-MEDIA-REC-023, RF-SWT-MEDIA-REC-024, scope=line, role=Test)
test('local credential gates never start a process; recovery deletes only abandoned owned operation directories', async (t) => {
  const f = await setup(t, () => assert.fail('extractor called'));
  const p = f.provider();
  const verify = async (code) => {
    assert.deepEqual(await p.status(), { block: { code, retryAt: null } });
    await assert.rejects(p.discover({}), isCode(code));
    assert.equal(f.calls.length, 0);
  };
  await chmod(f.cookieFile, 0o640);
  await verify('auth_invalid');
  await rm(f.cookieFile);
  await verify('auth_missing');
  await writeFile(join(f.root, 'target'), jar(), { mode: 0o600 });
  await symlink(join(f.root, 'target'), f.cookieFile);
  await verify('auth_invalid');
  await rm(f.cookieFile);
  execFileSync('/usr/bin/mkfifo', [f.cookieFile]);
  await verify('auth_invalid');
  await rm(f.cookieFile);
  await writeFile(f.cookieFile, jar(sentinel, 1600000000), { mode: 0o600 });
  await verify('auth_expired');
  await writeFile(f.cookieFile, `${jar()}${jar().split('\n')[1].replace('youtube.com', 'example.test')}\n`);
  await verify('auth_invalid');
  await writeFile(f.cookieFile, jar().split('\n').slice(0, 2).join('\n') + '\n');
  await verify('auth_invalid');
  await writeFile(f.cookieFile, jar().replaceAll('\t/\tTRUE\t', '\t/\tFALSE\t'));
  await verify('auth_invalid');
  await writeFile(f.cookieFile, '# Netscape HTTP Cookie File\n');
  await verify('auth_invalid');
  await mkdir(join(f.tempRoot, 'yt-op-ABCDEF'), { mode: 0o700 });
  await writeFile(join(f.tempRoot, 'yt-op-ABCDEF', 'cookies.txt'), jar(), { mode: 0o600 });
  await mkdir(join(f.tempRoot, 'unrelated'));
  await symlink(f.root, join(f.tempRoot, 'yt-op-GHIJKL'));
  await p.recover();
  assert.deepEqual((await readdir(f.tempRoot)).sort(), ['unrelated', 'yt-op-GHIJKL']);
});

// @relation(RF-SWT-MEDIA-REC-021, RF-SWT-MEDIA-REC-024, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('single provider slot, bounded waiters, discovery priority and recheck during admission', async (t) => {
  const entered = deferred(), release = deferred();
  let owner = '', authRequests = 0;
  const f = await setup(t, async (_exe, args, io) => {
    if (args.includes('-version')) return ok;
    if (args.at(-1).includes('/watch?')) {
      if (owner === 'acquisition') { entered.resolve(); await release.promise; }
      json(io, { id: a, formats: [] });
    } else {
      authRequests++;
      json(io, playlist(listId(args), listId(args) === 'playlists' ? [] : lists[listId(args)]));
    }
    return ok;
  });
  const p = f.provider();
  const acq = () => p.acquire({ videoKey: a, workDir: f.workDir });
  const order = [];
  // These tool probes must not run while the admitted acquisition is active.
  // Use the first acquisition's onStart to distinguish its metadata call.
  const active = assert.rejects(p.acquire({ videoKey: a, workDir: f.workDir, onStart: () => { owner = 'acquisition'; } }), isCode('no_compatible_source'));
  await entered.promise;
  const acqWaiting = assert.rejects(acq(), isCode('no_compatible_source')).then(() => order.push('acquisition'));
  const abort = new AbortController();
  const cancelled = assert.rejects(p.artwork({ kind: 'video', key: `avatar:g:${art}`, signal: abort.signal }), { name: 'AbortError' });
  const discovery = p.discover({ onStart: () => { owner = ''; order.push('discovery'); } });
  // Yield until the entry cookie checks have reached the lane queue.
  await Promise.all([assert.rejects(acq(), isCode('transient')), assert.rejects(p.discover({}), isCode('transient'))]);
  abort.abort();
  await cancelled;
  assert.equal(authRequests, 0);
  release.resolve();
  await Promise.all([active, discovery, acqWaiting]);
  assert.deepEqual(order, ['discovery', 'acquisition']);
});

// @relation(RF-SWT-MEDIA-REC-021, RF-SWT-MEDIA-REC-024, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('rejection sticks to the exact snapshot; longer throttle sticks across replacement and restart', async (t) => {
  let outcome = 'reject';
  const held = deferred(), release = deferred();
  const f = await setup(t, async (_exe, args, io) => {
    if (outcome === 'reject') { stderr(io, `ERROR: The provided YouTube account cookies are no longer valid. ${sentinel}`); return fail; }
    if (outcome === 'throttle') {
      held.resolve(); await release.promise;
      stderr(io, 'ERROR: HTTP Error 429: Too Many Requests\nREC-RETRY-AFTER: 86400'); return fail;
    }
    json(io, playlist(listId(args)));
    return ok;
  });
  const p = f.provider();
  await assert.rejects(p.discover({}), isCode('auth_rejected'));
  const calls = f.calls.length;
  assert.deepEqual(await f.provider().status(), { block: { code: 'auth_rejected', retryAt: null } });
  await assert.rejects(f.provider().discover({}), isCode('auth_rejected'));
  assert.equal(f.calls.length, calls);
  await writeFile(f.cookieFile, jar('replacement'));
  outcome = 'throttle';
  const retryAt = f.time.now + 86400000;
  const throttled = (e) => isCode('throttled')(e) && e.retryAt === retryAt;
  const inFlight = assert.rejects(p.discover({}), throttled);
  await held.promise;
  const waiting = assert.rejects(p.acquire({ videoKey: a, workDir: f.workDir, onStart: () => assert.fail('throttle escaped slot') }), throttled);
  release.resolve();
  await Promise.all([inFlight, waiting]);
  await writeFile(f.cookieFile, jar('replacement-again'));
  assert.deepEqual(await f.provider().status(), { block: { code: 'throttled', retryAt } });
  f.time.now = retryAt;
  outcome = 'ok';
  assert.equal((await f.provider().discover({})).playlists.length, 4);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('a very long Retry-After stays blocked with a wire-encodable deadline', async (t) => {
  const f = await setup(t, (_exe, _args, io) => {
    stderr(io, 'REC-RETRY-AFTER: 999999999999999999');
    return fail;
  });
  await assert.rejects(f.provider().discover({}), isCode('throttled'));
  const { block } = await f.provider().status();
  assert.equal(block.code, 'throttled');
  assert.equal(new Date(block.retryAt).toISOString(), '9999-12-31T23:59:59.999Z');
  const calls = f.calls.length;
  f.time.now += 4 * 60 * 60 * 1000;
  await assert.rejects(f.provider().discover({}), isCode('throttled'));
  assert.equal(f.calls.length, calls);
});

// @relation(RF-SWT-MEDIA-REC-010, RF-SWT-MEDIA-REC-024, scope=line, role=Test)
test('item-level availability errors do not reject the entire account', async (t) => {
  const f = await setup(t, (exe, _args, io) => {
    if (exe !== 'yt-dlp') return ok;
    stderr(io, 'ERROR: [youtube] This age-restricted video requires authentication.');
    return fail;
  });
  await assert.rejects(f.provider().acquire({ videoKey: a, workDir: f.workDir }), isCode('unavailable'));
  assert.deepEqual(await f.provider().status(), { block: null });
});

function makeClip(f, options = []) {
  const file = join(f.root, `clip-${options.join('').replace(/\W/g, '') || 'combined'}.mp4`);
  execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '0.25', '-c:v', 'libx264', '-profile:v', 'baseline',
    '-c:a', 'aac', ...options, file]);
  return file;
}

// @relation(RF-SWT-MEDIA-REC-021, RF-SWT-MEDIA-REC-023, RF-SWT-MEDIA-REC-028, scope=line, role=Test)
test('cancellation does not discard an observed provider-wide wait', async (t) => {
  const controller = new AbortController();
  const f = await setup(t, (_exe, _args, io) => {
    stderr(io, 'REC-RETRY-AFTER: 3600');
    controller.abort();
    return fail;
  });
  await assert.rejects(f.provider().discover({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(await f.provider().status(), { block: { code: 'throttled', retryAt: f.time.now + 3600000 } });
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-012, RF-SWT-MEDIA-REC-013, RF-SWT-MEDIA-REC-015, RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('preselects exact eligible direct sources, stream-copies combined and split tracks and validates the result', async (t) => {
  const files = {}, selected = [], progress = [];
  let phase = 'combined', processed = false;
  const f = await setup(t, async (exe, args, io) => {
    if (exe !== 'yt-dlp') return systemRun(exe, args, io);
    if (!args.includes('--load-info-json')) {
      const above = format('over', 1080), unknown = format('unknown', undefined);
      const incompatible = format('vp9', 720, { vcodec: 'vp09.00.31' });
      const video = format('video', 480, { acodec: 'none' });
      json(io, { id: a, formats: [above, unknown, incompatible, ...(phase === 'combined' ? [format('combined', 720), video, audio] : phase === 'split' ? [video, audio] : [])] });
    } else {
      assert.equal(processed, false);
      const manifest = JSON.parse(await readFile(resolve(io.cwd, args[args.indexOf('--load-info-json') + 1]), 'utf8'));
      const filename = resolve(io.cwd, args[args.indexOf('-o') + 1]);
      selected.push(manifest.format_id);
      await copyFile(files[manifest.format_id], filename);
      io.onStdout(Buffer.from('rec-progress:123\tNA\tNA\n'));
    }
    return ok;
  });
  files.combined = makeClip(f);
  files.video = makeClip(f, ['-an']);
  files.audio = makeClip(f, ['-vn']);
  const acquire = () => f.provider().acquire({ videoKey: a, workDir: f.workDir,
    onProcessing: () => { processed = true; }, onProgress: (state) => progress.push(state) });
  for (const mode of ['combined', 'split']) {
    phase = mode; processed = false;
    const result = await acquire();
    assert.equal(result.file, join(f.workDir, 'result.mp4'));
    assert.ok(result.durationMs >= 200 && result.durationMs <= 310);
    assert.deepEqual(await readdir(f.workDir), ['result.mp4']);
    assert.equal(processed, true);
    await rm(result.file);
  }
  assert.deepEqual(selected, ['combined', 'video', 'audio']);
  const [combined, video, sound] = await Promise.all(['combined', 'video', 'audio'].map(async key => (await stat(files[key])).size));
  assert.deepEqual(progress.map(x => x.transferredBytes), [123, combined, 123, video, video + 123, video + sound]);
  assert.ok(progress.every(x => x.totalBytes === null && x.etaMs === null));
  phase = 'none';
  await assert.rejects(acquire(), isCode('no_compatible_source'));
  assert.equal(selected.length, 3);
});

// @relation(RF-SWT-MEDIA-REC-013, RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('decodable video and audio with mismatched timelines are not published', async (t) => {
  let source;
  const f = await setup(t, async (exe, args, io) => {
    if (exe !== 'yt-dlp') return systemRun(exe, args, io);
    if (args.includes('--load-info-json')) await copyFile(source, resolve(io.cwd, args[args.indexOf('-o') + 1]));
    else json(io, { id: a, formats: [format('combined', 720)] });
    return ok;
  });
  source = join(f.root, 'mismatched.mp4');
  execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=24:duration=0.25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=2',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac', source]);
  await assert.rejects(f.provider().acquire({ videoKey: a, workDir: f.workDir }), isCode('invalid_output'));
  assert.deepEqual(await readdir(f.workDir), []);
});

// @relation(RF-SWT-MEDIA-REC-013, RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('missing tracks, corrupt bytes and cancellation during processing leave no result or staging', async (t) => {
  let source;
  const f = await setup(t, async (exe, args, io) => {
    if (exe !== 'yt-dlp') return systemRun(exe, args, io);
    if (args.includes('--load-info-json')) await copyFile(source, resolve(io.cwd, args[args.indexOf('-o') + 1]));
    else json(io, { id: a, formats: [format('combined', 720)] });
    return ok;
  });
  const p = f.provider();
  const options = { videoKey: a, workDir: f.workDir };
  source = makeClip(f, ['-an']);
  await assert.rejects(p.acquire(options), isCode('invalid_output'));
  source = join(f.root, 'corrupt');
  await writeFile(source, 'not media');
  await assert.rejects(p.acquire(options), isCode('invalid_output'));
  source = makeClip(f);
  const controller = new AbortController();
  await assert.rejects(p.acquire({ ...options, signal: controller.signal, onProcessing: () => controller.abort() }), { name: 'AbortError' });
  assert.deepEqual(await readdir(f.workDir), []);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-016, RF-SWT-MEDIA-REC-019, scope=line, role=Test)
test('space exhaustion during staging fails without replacing an existing result', async (t) => {
  const f = await setup(t, async (exe, args, io) => {
    if (exe !== 'yt-dlp') return systemRun(exe, args, io);
    if (args.includes('--load-info-json')) {
      await writeFile(`${args.at(-1)}.part`, 'partial test bytes');
      stderr(io, 'ERROR: unable to write data: No space left on device');
      return fail;
    }
    json(io, { id: a, formats: [format('combined', 720)] });
    return ok;
  });
  const path = join(f.workDir, 'result.mp4');
  await writeFile(path, 'prior fixture');
  await assert.rejects(f.provider().acquire({ videoKey: a, workDir: f.workDir }), isCode('no_space'));
  assert.equal(await readFile(path, 'utf8'), 'prior fixture');
  assert.deepEqual(await readdir(f.workDir), ['result.mp4']);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-010, RF-SWT-MEDIA-REC-023, scope=line, role=Test)
test('missing system dependencies only degrade calls that use them; onStart throwing prevents requests', async (t) => {
  const f = await setup(t, (exe, args, io) => {
    if (exe !== 'yt-dlp') throw Object.assign(new Error(sentinel), { code: 'ENOENT' });
    json(io, playlist(listId(args)));
    return ok;
  });
  const p = f.provider();
  await assert.rejects(p.acquire({ videoKey: a, workDir: f.workDir, onStart: () => assert.fail('missing tool') }), isCode('dependency_missing'));
  assert.equal((await p.discover({})).playlists.length, 4);
  const started = f.calls.filter(call => !call.args.includes('--version')).length;
  const error = new Error('abort dispatch');
  await assert.rejects(p.discover({ onStart: () => { throw error; } }), error);
  assert.equal(f.calls.filter(call => !call.args.includes('--version')).length, started);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

// @relation(RF-SWT-MEDIA-REC-023, scope=line, role=Test)
test('real no-shell runner terminates and awaits a child on abort', async () => {
  const controller = new AbortController();
  let pid;
  const running = systemRun('node', ['-e', 'process.on("SIGTERM",()=>{});console.log(process.pid);setInterval(()=>{}, 1000)'], {
    cwd: tmpdir(), env: {}, signal: controller.signal,
    onStdout: chunk => { pid = Number(chunk.toString()); controller.abort(); }, onStderr: () => {},
  });
  await assert.rejects(running, { name: 'AbortError' });
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

// @relation(RF-SWT-MEDIA-REC-025, scope=line, role=Test)
test('artwork rejects raw URLs, oversized/non-raster payloads, private DNS and redirects', async (t) => {
  const f = await setup(t, () => assert.fail('no extractor for artwork'));
  await assert.rejects(f.provider().artwork({ kind: 'playlist', key: 'https://yt3.ggpht.com/private?sig=secret' }), isCode('unavailable'));
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
  assert.equal(rasterMime(tinyPng), 'image/png');
  const text = Buffer.from('comment\0https://example.invalid/?signature=private');
  const chunk = Buffer.alloc(text.length + 12);
  chunk.writeUInt32BE(text.length);
  chunk.write('tEXt', 4);
  text.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  assert.equal(rasterMime(Buffer.concat([tinyPng.subarray(0, -12), chunk, tinyPng.subarray(-12)])), null);
  assert.equal(rasterMime(tinyPng.subarray(0, -3)), null);
  assert.equal(rasterMime(Buffer.from('<svg/>')), null);
  assert.equal(rasterMime(Buffer.alloc(262145)), null);
  const jpeg = size => execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=red:s=${size}`,
    '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', '-']);
  const tinyJpeg = jpeg('16x16');
  assert.equal(rasterMime(tinyJpeg), 'image/jpeg');
  assert.equal(rasterMime(jpeg('514x16')), null);
  const destination = new URL(`https://yt3.ggpht.com/${art}=s512`);
  await assert.rejects(fetchRaster(destination, undefined, {
    lookup: async () => [{ address: '127.0.0.1', family: 4 }], request: () => assert.fail('private address connected'),
  }), isCode('unavailable'));
  // Real parser on a synthetic HTTP response; no lookup or socket escapes the test.
  const reply = (status, bytes = tinyPng, mime = 'image/png', retryAfter) => (_url, options, onResponse) => {
    options.lookup('yt3.ggpht.com', {}, (_error, address, family) => {
      assert.equal(address, '8.8.8.8');
      assert.equal(family, 4);
    });
    const request = new EventEmitter();
    request.end = () => {
      const response = Readable.from([bytes]);
      response.statusCode = status;
      response.headers = { location: 'https://127.0.0.1/', 'content-type': mime, 'retry-after': retryAfter };
      onResponse(response);
    };
    return request;
  };
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const thumbnail = artworkURL('video', 'thumbnail:mq:v1', 'Abc_123-xyz');
  assert.equal(thumbnail.href, 'https://i.ytimg.com/vi/Abc_123-xyz/mqdefault.jpg');
  for (const key of [null, '../anything', 'bad/name123', 'too-long-123', 'https://example.invalid/']) {
    assert.throws(() => artworkURL('video', 'thumbnail:mq:v1', key), isCode('unavailable'));
  }
  assert.throws(() => artworkURL('playlist', 'thumbnail:mq:v1', a), isCode('unavailable'));
  for (const href of [`${thumbnail}?signature=secret`, `${thumbnail}#bad`, thumbnail.href.replace('i.ytimg.com', 'yt3.ggpht.com'),
    thumbnail.href.replace('mqdefault', 'maxresdefault'), `https://i.ytimg.com/${art}=s512`]) {
    await assert.rejects(fetchRaster(new URL(href), undefined, { lookup: () => assert.fail('unexpected DNS') }), isCode('unavailable'));
  }
  const image = await fetchRaster(thumbnail, undefined, { lookup, request(url, options, respond) {
    assert.equal(url.href, thumbnail.href);
    assert.equal(options.headers.cookie, undefined);
    return reply(200, tinyJpeg, 'image/jpeg')(url, options, respond);
  } });
  assert.equal(image.mime, 'image/jpeg');
  assert.equal(rasterMime(image.bytes), 'image/jpeg');
  for (const status of [404, 410]) {
    await assert.rejects(fetchRaster(thumbnail, undefined, { lookup, request: reply(status) }), isCode('artwork_missing'));
  }
  for (const status of [302, 403, 500, 503]) {
    await assert.rejects(fetchRaster(thumbnail, undefined, { lookup, request: reply(status) }), isCode('unavailable'));
  }
  await assert.rejects(fetchRaster(thumbnail, undefined, { lookup, request: reply(429) }), isCode('throttled'));
  await assert.rejects(fetchRaster(thumbnail, undefined, {
    lookup, now: () => 1000, request: reply(503, tinyPng, 'text/html', '1800'),
  }), { code: 'throttled', retryAt: 1801000 });
  await assert.rejects(fetchRaster(thumbnail, undefined, { lookup, request: reply(200, Buffer.from('blocked'), 'text/html') }), isCode('unavailable'));
  for (const bytes of [tinyPng.subarray(0, -3), Buffer.alloc(262145)]) {
    await assert.rejects(fetchRaster(thumbnail, undefined, { lookup, request: reply(200, bytes) }), isCode('invalid_output'));
  }
  await assert.rejects(fetchRaster(destination, undefined, { lookup, request: reply(302) }), isCode('unavailable'));
  assert.deepEqual(await fetchRaster(destination, undefined, { lookup, request: reply(200) }), { mime: 'image/png', bytes: tinyPng });
  const metadata = Buffer.alloc(4 + text.length);
  metadata.writeUInt16BE(0xffe1); // APP1 (EXIF/XMP)
  metadata.writeUInt16BE(2 + text.length, 2);
  text.copy(metadata, 4);
  const withMetadata = Buffer.concat([tinyJpeg.subarray(0, 2), metadata, tinyJpeg.subarray(2)]);
  const sanitized = await fetchRaster(destination, undefined, { lookup, request: reply(200, withMetadata, 'image/jpeg') });
  assert.deepEqual(image, sanitized); // same metadata stripping on both approved hosts
  assert.equal(sanitized.mime, 'image/jpeg');
  assert.ok(!sanitized.bytes.includes(text));
  assert.equal(rasterMime(sanitized.bytes), 'image/jpeg');
});
