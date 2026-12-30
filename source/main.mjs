import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkoutPath } from './paths.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from './peer.mjs';
import { collect, media } from './collector.mjs';
import { Library, demand } from './library.mjs';
import { createMediaDispatch, isMediaMethod } from './media-dispatch.mjs';
import { createArtwork } from './media-artwork.mjs';
import { createMediaLibrary, migrate as migrateLibrary } from './media-library.mjs';
import { createYouTubeProvider, migrate as migrateProvider } from './youtube-provider.mjs';
import { createYouTubeCatalog, migrate as migrateCatalog } from './youtube-catalog.mjs';
import { createMediaAcquisition, migrate as migrateAcquisition } from './media-acquisition.mjs';
import { createViewingHistory, migrate as migrateViewing } from './viewing-history.mjs';
import { createPodcastAudio } from './podcast-audio.mjs';

// @relation(RF-SW-REC-001, scope=range_start, role=Implementation)
const env=process.env;
const port=Number(env.REFAINERY_NOC_MODULE_PORT || 8001);
const stop=new AbortController();
const signal=stop.signal;
process.umask(0o077);
for (const event of ['SIGINT','SIGTERM']) process.on(event,()=>stop.abort());
async function file(config,name,secret=false) {
  const f=await open(join(config,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=await f.stat();
    demand(s.isFile() && s.uid===process.getuid() && s.size<=(secret?128:name==='settings.json'?4096:4194304) && !(s.mode & (secret?0o077:0o022)));
    return new TextDecoder('utf8',{fatal:true}).decode(await f.readFile());
  } finally { await f.close(); }
}
async function privateDir(dir,create=false) {
  if (create) await mkdir(dir,{recursive:true,mode:0o700});
  const s=await lstat(dir);
  demand(s.isDirectory() && s.uid===process.getuid() && !(s.mode & 0o077));
  return s;
}
async function privateDbPath(path) {
  try {
    const s=await lstat(path);
    demand(s.isFile() && s.uid===process.getuid() && !(s.mode & 0o077));
  } catch (e) { if (e.code!=='ENOENT') throw e; }
}
function lane(name,idleMs,step) {
  let pending=false, waiter;
  return {
    wake() { pending=true; waiter?.abort(); },
    async run() {
      while (!signal.aborted) {
        pending=false;
        try { await step(); }
        catch { if (!signal.aborted) console.error(`REC: ${name} step failed.`); }
        if (!pending && !signal.aborted) {
          waiter=new AbortController();
          await delay(idleMs,undefined,{signal:AbortSignal.any([signal,waiter.signal])}).catch(()=>{});
          waiter=undefined;
        }
      }
    },
  };
}

// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-010, scope=range_start, role=Implementation)
async function setupMedia(db,config,state) {
  const roots=join(state,'media');
  await privateDir(roots,true);
  const completedRoot=join(roots,'completed'), workRoot=join(roots,'work'), artworkRoot=join(roots,'artwork');
  const tempRoot=join(state,'provider-tmp');
  const [completed,work]=await Promise.all([completedRoot,workRoot,artworkRoot,tempRoot].map(dir=>privateDir(dir,true)));
  demand(completed.dev===work.dev);
  const ctx=db.mediaContext();
  for (const [owner,migrate] of Object.entries({library:migrateLibrary,provider:migrateProvider,catalog:migrateCatalog,
    acquisition:migrateAcquisition,viewing:migrateViewing})) db.migrateMedia(owner,migrate);
  const provider=createYouTubeProvider(ctx,{cookieFile:join(config,'youtube.cookies.txt'),tempRoot});
  const library=createMediaLibrary(ctx,{completedRoot,workRoot});
  const catalog=createYouTubeCatalog(ctx,{provider});
  const acquisition=createMediaAcquisition(ctx,{provider,catalog,library,workRoot});
  const viewing=createViewingHistory(ctx,{videoInfo:id=>library.find(id) ?? catalog.video(id)});
  await provider.recover();
  await library.recover();
  catalog.recover();
  await acquisition.recover();
  for await (const entry of await opendir(artworkRoot)) {
    if (/^\.pending-[a-f0-9]{32}$/.test(entry.name) && !entry.isDirectory())
      await unlink(join(artworkRoot,entry.name));
  }
  const artwork=createArtwork(ctx,{provider,catalog,artworkRoot});
  await artwork.recover(signal);
  const thumbnails=lane('YouTube artwork',1000,()=>artwork.step({signal}));
  const durations=db.observeMediaDurations(viewing.reconcileDuration);
  const discovery=lane('YouTube catalog',1000,()=>{ durations.flush(); return catalog.step({signal}); });
  const jobs=lane('media acquisition',1000,()=>acquisition.step({signal}));
  const dispatch=createMediaDispatch({ctx,catalog,acquisition,library,viewing,artworkRoot,snapshotReady:durations.ready,
    onCommand(action,outcome) {
      if (outcome==='unchanged') return;
      if (action==='refresh') discovery.wake();
      if (['download','playlist','pause','resume','cancel','retry'].includes(action)) jobs.wake();
    },
  });
  return {discovery,jobs,thumbnails,dispatch,library};
}
// @relation(RF-SW-MEDIA-REC-004, RF-SW-MEDIA-REC-010, scope=range_end)

async function run() {
  demand(Number.isInteger(port) && port>0 && port<65536);
  const config=join(checkoutPath(env.REFAINERY_CONFIG_DIR),'rec');
  const state=join(checkoutPath(env.REFAINERY_STATE_DIR),'rec');
  await privateDir(config);
  await privateDir(state,true);
  const key=(await file(config,'module.key',true)).trim();
  demand(/^[0-9a-f]{64}$/.test(key));
  const lockPath=join(state,'service-lock.sqlite'), dbPath=join(state,'library.sqlite');
  await privateDbPath(lockPath);
  const lock=new DatabaseSync(lockPath);
  let db, audio, hup, reloading;
  try {
    lock.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');
    await Promise.all([dbPath,`${dbPath}-wal`,`${dbPath}-shm`].map(privateDbPath));
    db=new Library(dbPath);
    const runtime=await setupMedia(db,config,state);
    // @relation(RF-SW-REC-POD-002, scope=range_start, role=Implementation)
    const privateDirPath=join(state,'podcasts');
    await privateDir(privateDirPath,true);
    audio=createPodcastAudio(db,{root:privateDirPath,signal});
    const podcasts=lane('podcast audio',1000,()=>audio.step());
    // @relation(RF-SW-REC-POD-002, scope=range_end)
    // @relation(RF-SW-REC-002, scope=range_start, role=Implementation)
    const inputs=[['news','subscriptions.opml'],['podcast','podcasts.opml']];
    const previous=new Map();
    let previousSettings;
    async function reloadFiles() {
      const optional=name=>file(config,name).catch(e=>e.code==='ENOENT'?undefined:'');
      const [settings,...opml]=await Promise.all([optional('settings.json'),...inputs.map(([,name])=>optional(name))]);
      if (settings!==previousSettings) {
        if (settings!==undefined) {
          try { db.schedule(settings); } catch {
            console.error('Invalid rec/settings.json; retaining the last collection interval.');
          }
        }
        previousSettings=settings;
      }
      for (const [i,[collection]] of inputs.entries()) {
        if (previous.has(collection) && previous.get(collection)===opml[i]) continue;
        db.configure(opml[i],collection);
        previous.set(collection,opml[i]);
      }
    }
    const reload=()=>reloading ??= reloadFiles().finally(()=>{reloading=undefined;});
    await reload();
    const rss=lane('RSS collection',5000,async()=>{ await reload(); if (!signal.aborted) await collect(db); });
    hup=()=>{
      if (!signal.aborted) void reload().catch(()=>console.error('REC: RSS reload failed.')).finally(rss.wake);
    };
    // @relation(RF-SW-REC-002, scope=range_end)
    process.on('SIGHUP',hup);
    async function storage(p,purge) {
      demand(p && typeof p==='object' && !Array.isArray(p) && (purge ?
        Object.keys(p).length===2 && ['podcasts','youtube'].includes(p.category) &&
        typeof p.basis==='string' && /^[a-f0-9]{64}$/.test(p.basis) : !Object.keys(p).length));
      const podcasts=await audio.storage(p.category==='podcasts' ? p.basis : undefined);
      const youtube=runtime.library.storage(p.category==='youtube' ? p.basis : undefined);
      const {news}=db.db.prepare(`SELECT coalesce(sum(length(CAST(body AS BLOB))),0) news FROM bodies
        WHERE ref IN (SELECT json_extract(data,'$.ref') FROM library_items JOIN current USING(id) JOIN changes USING(seq)
          WHERE source IN (SELECT sources.id FROM sources JOIN current USING(id) JOIN changes USING(seq)
            WHERE coalesce(json_extract(data,'$.newsKnown'),1)))`).get();
      return {news,podcasts:podcasts.bytes,youtube:youtube.bytes,audioBasis:podcasts.basis,videoBasis:youtube.basis};
    }
    function dispatch(method,p,deliverySignal) {
      switch (method) {
        case 'rec.sync': return db.sync(p.cursor,p);
        case 'rec.bodies': return db.bodies(p.refs,p);
        case 'rec.item': return db.item(p.id);
        case 'rec.media': return media(db,p);
        case 'rec.read': return db.read(p);
        case 'rec.storage': case 'rec.purge': return storage(p,method==='rec.purge');
        // @relation(RF-SW-REC-POD-004, scope=line, role=Implementation)
        case 'rec.podcast': return db.podcast(p);
        case 'rec.receipt': return db.receipt(p.operationId);
        // @relation(RF-SW-REC-POD-002, scope=line, role=Implementation)
        case 'rec.audio': case 'rec.play': return audio.request(method,p,deliverySignal);
        default: if (isMediaMethod(method)) return runtime.dispatch(method,p,deliverySignal);
      }
      demand(false,404);
    }
    const peer=lane('peer connection',1000,()=>connect(port,key,dispatch,signal));
    await Promise.all([peer.run(),rss.run(),podcasts.run(),runtime.discovery.run(),runtime.jobs.run(),runtime.thumbnails.run()]);
  } finally {
    if (hup) process.off('SIGHUP',hup);
    await reloading?.catch(()=>{});
    try { await audio?.close(); }
    finally { try { db?.close(); } finally { lock.close(); } }
  }
}
// @relation(RF-SW-REC-001, scope=range_end)
try { await run(); } catch {
  stop.abort();
  console.error('REC unavailable: check private config, state and whether REC is already running.');
  process.exitCode=1;
}
