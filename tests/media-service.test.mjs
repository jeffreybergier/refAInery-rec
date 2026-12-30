import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createMediaLibrary, migrate as migrateLibrary } from '../source/media-library.mjs';
import { createYouTubeCatalog, migrate as migrateCatalog } from '../source/youtube-catalog.mjs';
import { createMediaAcquisition, migrate as migrateAcquisition } from '../source/media-acquisition.mjs';
import { createViewingHistory, migrate as migrateViewing } from '../source/viewing-history.mjs';
import { join } from 'node:path';
import { Library } from '../source/library.mjs';
import { createMediaDispatch } from '../source/media-dispatch.mjs';
import { createArtwork } from '../source/media-artwork.mjs';

const id=n=>n.toString(16).padStart(64,'0');
const videoId=id(1000), playlistId=id(2000), repId=id(3000), jobId=id(4000);
const file={id:repId,videoId,revision:id(1),profile:'youtube-mp4-720-v1',mime:'video/mp4',bytes:5,durationMs:600000,completedAt:1};
const sync={state:'blocked',retryPending:false,lastAttemptAt:1,lastSuccessAt:1,lastFailure:{code:'auth_expired',retryAt:null},nextEligibleAt:null};
function fixture(db,{now=()=>0,artworkRoot,artwork,artworkTarget=()=>({kind:'video',key:'private-target'}),
  usage=()=>({completedBytes:5,incompleteBytes:2})}={}) {
  const ctx=db.mediaContext(now);
  const p=(kind,key,value)=>ctx.atomic(()=>ctx.project(kind,key,value));
  const job={id:jobId,videoId,representationId:repId,state:'queued',transferredBytes:0,totalBytes:null,etaMs:null,failure:null,updatedAt:0};
  const dispatch=createMediaDispatch({ctx,provider:{artwork},catalog:{status:()=>sync,requestRefresh:()=>({sync}),
    artworkReady:id=>!!artworkTarget(id)},
    acquisition:{accept:()=>{
      ctx.project('job',jobId,job);
      return {entries:[{videoId,outcome:'queued',jobId,representationId:repId}]};
    }},library:{usage,stat:()=>file,read:async()=>{throw Object.assign(Error('private path'),{status:416});}},viewing:{
      apply:({videoId,positionMs})=>{ctx.project('viewing',videoId,{videoId,version:1,viewed:true,completed:false,bookmarkMs:positionMs});
        return {viewing:{version:1},generation:0};}
    },artworkRoot});
  return {dispatch,p};
}
const video={id:videoId,title:'visible',channel:null,durationMs:600000,publishedAt:'2024-01-01',artworkId:null,availability:'private'};

// @relation(RF-SWT-MEDIA-REC-007, RF-SWT-MEDIA-REC-010, scope=line, role=Test)
test('snapshot continuations replay the same bounded page, preserving joins and usage across writes',async t=>{
  const db=new Library(':memory:'); t.after(()=>db.close());
  let now=0, use=5;
  const {dispatch,p}=fixture(db,{now:()=>now,usage:()=>({completedBytes:use,incompleteBytes:0})});
  const rss=db.sync();
  p('youtube-sync','youtube',sync);
  p('video',videoId,video);
  p('representation',repId,file);
  p('playlist',playlistId,{id:playlistId,kind:'playlist',title:'saved',artworkId:null,entryCount:70});
  for(let n=69;n>=0;n--) p('entry',id(n),{id:id(n),ordinal:69-n,playlistId,videoId,title:null,availability:'private'});
  assert.deepEqual(db.sync(),rss);
  const first=await dispatch('rec.catalog',{cursor:null});
  assert.deepEqual(first.rows.slice(0,3).map(r=>r.type),['status','playlist','video']);
  assert.equal(first.rows.length,64);
  assert.equal(first.rows[0].failure,'expired_credentials');
  assert.equal(first.rows[0].completeBytes,5);
  assert.equal(first.rows[1].downloadedCount,70);
  assert.equal(first.rows[2].file.revision,`rv_${file.revision}`);
  assert.deepEqual(first.rows[2].view,{version:0,viewed:false,completed:false,positionMs:null});
  p('representation',repId,null);
  p('entry',id(0),null);
  use=0;
  const last=await dispatch('rec.catalog',{cursor:first.next});
  assert.deepEqual(last.rows.map(r=>r.ordinal),[61,62,63,64,65,66,67,68,69]);
  assert.equal(last.next,null);
  assert.deepEqual(await dispatch('rec.catalog',{cursor:first.next}),last);
  assert.equal((await dispatch('rec.catalog',{cursor:null})).rows[1].downloadedCount,0);
  for(let i=0;i<7;i++) await dispatch('rec.catalog',{cursor:null});
  assert.deepEqual(await dispatch('rec.catalog',{cursor:first.next}),{error:'snapshot_expired'});
  const live=await dispatch('rec.catalog',{cursor:null});
  now=300000;
  assert.deepEqual(await dispatch('rec.catalog',{cursor:live.next}),{error:'snapshot_expired'});
});

// @relation(RF-SWT-MEDIA-REC-017, RF-SWT-MEDIA-REC-026, scope=line, role=Test)
test('receipts are canonical, durable, and separate from RSS; invalid fields and guards get wire errors',async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-receipts-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'db');
  let db=new Library(path); t.after(()=>db.close());
  const first=fixture(db);
  const operationId=randomUUID(), refresh={operationId,action:'refresh',id:null};
  const result=await first.dispatch('rec.control',refresh);
  assert.equal(result.outcome,'deferred');
  assert.throws(()=>db.receipt(operationId),{status:404});
  db.close(); db=new Library(path);
  const {dispatch}=fixture(db);
  assert.deepEqual(await dispatch('rec.control',{id:null,action:'refresh',operationId}),result);
  assert.deepEqual(await dispatch('rec.control',{...refresh,action:'clear',historyEpoch:0}),{error:'operation_conflict'});
  assert.deepEqual(await dispatch('rec.control',{...refresh,unexpected:true}),{error:'invalid_request'});
  const download={operationId:randomUUID(),action:'download',id:`ytv_${videoId}`};
  const accepted=await dispatch('rec.control',download);
  assert.equal(accepted.outcome,'accepted'); assert.equal(accepted.jobId,`rcj_${jobId}`);
  assert.equal((await dispatch('rec.control',{...download,operationId:randomUUID()})).outcome,'unchanged');
  const view={...download,operationId:randomUUID(),action:'view',event:'start',playId:randomUUID(),baseVersion:0,historyEpoch:0,positionMs:100000,durationMs:null};
  assert.deepEqual(await dispatch('rec.control',view),{error:'invalid_request'});
  assert.equal((await dispatch('rec.control',{...view,playId:view.operationId})).viewVersion,1);
  assert.deepEqual(await dispatch('rec.file',{id:`rcf_${repId}`,revision:`rv_${file.revision}`,offset:3,length:3}),{error:'invalid_range',total:5});
});

// @relation(RF-SWT-MEDIA-REC-010, RF-SWT-MEDIA-REC-026, RF-SWT-MEDIA-REC-027, scope=line, role=Test)
test('real workers retain completed bytes and history under provider loss and reconcile the verified duration',async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-media-workers-'));
  const db=new Library(':memory:'); t.after(()=>{db.close(); rmSync(root,{recursive:true,force:true});});
  const completedRoot=join(root,'completed'), workRoot=join(root,'work');
  await Promise.all([mkdir(completedRoot),mkdir(workRoot)]);
  let now=1000, block=null, acquisitions=0;
  const ctx=db.mediaContext(()=>now);
  for (const [name,migrate] of Object.entries({library:migrateLibrary,catalog:migrateCatalog,acquisition:migrateAcquisition,
    viewing:migrateViewing})) db.migrateMedia(name,migrate);
  const provider={
    status:async()=>({block}),
    discover:async({onStart})=>{
      onStart();
      return {playlists:[{key:'watch-later',title:'fixture',artworkKey:null,entries:[{
        occurrenceKey:'p:fixture',videoKey:'AAAAAAAAAAA',title:'fixture',channel:null,durationMs:600000,
        artworkKey:null,publishedAt:null,availability:'available',
      }]}]};
    },
    acquire:async({workDir,onStart,onProgress,onProcessing})=>{
      acquisitions++; onStart(); onProgress({transferredBytes:4,totalBytes:4,etaMs:0}); onProcessing();
      const file=join(workDir,'result.mp4'); await writeFile(file,'abcd');
      return {file,durationMs:420000};
    },
  };
  const library=createMediaLibrary(ctx,{completedRoot,workRoot});
  const catalog=createYouTubeCatalog(ctx,{provider});
  const acquisition=createMediaAcquisition(ctx,{provider,catalog,library,workRoot});
  const viewing=createViewingHistory(ctx,{videoInfo:id=>library.find(id) ?? catalog.video(id)});
  catalog.recover(); await acquisition.recover();
  db.observeMediaDurations(viewing.reconcileDuration);
  const dispatch=createMediaDispatch({ctx,provider,catalog,acquisition,library,viewing});
  const signal=new AbortController().signal;
  const rows=async()=>(await dispatch('rec.catalog',{cursor:null})).rows;
  const findVideo=async()=> (await rows()).find(row=>row.type==='video');
  await catalog.step({signal});
  const video=await findVideo();
  const operationId=randomUUID();
  const start={operationId,action:'view',id:video.id,event:'start',playId:operationId,baseVersion:0,historyEpoch:0,
    positionMs:150000,durationMs:null};
  const accepted=await dispatch('rec.control',start);
  assert.equal(accepted.viewVersion,1);
  assert.equal((await findVideo()).view.positionMs,150000);
  await acquisition.step({signal});
  assert.equal(acquisitions,0);
  const download=await dispatch('rec.control',{operationId:randomUUID(),action:'download',id:video.id});
  assert.equal(download.outcome,'accepted');
  await acquisition.step({signal});
  const ready=await findVideo();
  assert.equal(acquisitions,1);
  assert.equal(ready.view.version,2);
  assert.equal(ready.view.positionMs,null);
  assert.equal(ready.file.total,4);
  assert.equal((await rows()).find(row=>row.kind==='job').state,'completed');
  block={code:'auth_missing',retryAt:null}; now+=4*60*60*1000;
  await catalog.step({signal});
  assert.equal((await rows())[0].failure,'missing_credentials');
  const {id,revision}=ready.file;
  assert.equal((await dispatch('rec.file',{id,revision,offset:1,length:3})).data,Buffer.from('bcd').toString('base64'));
  assert.deepEqual(await dispatch('rec.control',start),accepted);
  assert.equal((await dispatch('rec.control',{operationId:randomUUID(),action:'remove',id,revision})).outcome,'accepted');
  assert.deepEqual(await dispatch('rec.file',{id,revision,offset:1,length:3}),{error:'not_found'});
  assert.equal((await rows()).filter(row=>row.kind==='history').length,1);
});

// @relation(RF-SWT-MEDIA-REC-006, RF-SWT-MEDIA-REC-025, scope=line, role=Test)
test('video thumbnails backfill privately, publish once in the background and survive restart',async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-video-thumbnails-'));
  const artworkRoot=join(root,'artwork'); await mkdir(artworkRoot);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64');
  const videoKey='Abc_123-xyz';
  let db, worker, calls=0;
  t.after(()=>{ db?.close(); rmSync(root,{recursive:true,force:true}); });
  function start(seed=false) {
    db=new Library(join(root,'db'));
    const ctx=db.mediaContext(()=>1000);
    db.migrateMedia('catalog',migrateCatalog);
    if (seed) ctx.atomic(()=>{
      const insert=ctx.db.prepare('INSERT INTO yt_videos VALUES (?,?,NULL,NULL,?)');
      for (const [i,key,availability] of [[1,videoKey,'unknown'],[2,'BBBBBBBBBBB','private']]) {
        const record={...video,id:id(i),availability};
        insert.run(record.id,key,JSON.stringify(record)); ctx.project('video',record.id,record);
      }
    });
    const provider={async artwork(target) {
      calls++;
      assert.equal(target.kind,'video'); assert.equal(target.videoKey,videoKey);
      assert.equal(target.key,'thumbnail:mq:v1');
      return {mime:'image/png',bytes:png};
    }};
    const catalog=createYouTubeCatalog(ctx,{provider}); catalog.recover();
    worker={ctx,catalog,provider,artworkRoot};
    return createMediaDispatch({ctx,catalog,artworkRoot,
      library:{usage:async()=>({completedBytes:0,incompleteBytes:0})}});
  }
  const dispatch=start(true);
  const before=await dispatch('rec.catalog',{cursor:null});
  assert.deepEqual(before.rows.filter(row=>row.type==='video').map(row=>row.artworkId),[null,null]);
  const art=createArtwork(worker.ctx,worker);
  await art.recover();
  const candidate=db.db.prepare('SELECT artwork_id FROM yt_videos WHERE video_key=?').get(videoKey).artwork_id;
  assert.deepEqual(await dispatch('rec.artwork',{id:`rca_${candidate}`}),{error:'not_found'});
  assert.equal(calls,0);
  await art.step();
  const page=await dispatch('rec.catalog',{cursor:null});
  const [first,unavailable]=page.rows.filter(row=>row.type==='video');
  assert.equal(calls,1);
  assert.match(first.artworkId,/^rca_[a-f0-9]{64}$/);
  assert.equal(unavailable.artworkId,null);
  assert.ok(!JSON.stringify(page).includes(videoKey));
  const params={id:first.artworkId}, expected={...params,mime:'image/png',data:png.toString('base64')};
  const replies=await Promise.all([dispatch('rec.artwork',params),dispatch('rec.artwork',params)]);
  assert.deepEqual(replies,[expected,expected]);
  assert.equal(calls,1);
  db.close();
  const after=start();
  const restarted=createArtwork(worker.ctx,worker);
  await restarted.recover(); await restarted.step();
  assert.deepEqual(await after('rec.catalog',{cursor:null}),page);
  assert.deepEqual(await after('rec.artwork',params),expected);
  assert.equal(calls,1);
});

// @relation(RF-SWT-MEDIA-REC-025, scope=line, role=Test)
test('only scoped raster artwork is returned, and provider errors never escape',async t=>{
  const db=new Library(':memory:'); t.after(()=>db.close());
  const artworkRoot=mkdtempSync(join(tmpdir(),'rec-artwork-')); t.after(()=>rmSync(artworkRoot,{recursive:true,force:true}));
  const params={id:`rca_${id(1)}`};
  const file=join(artworkRoot,id(1));
  await writeFile(file,'<svg>private-url</svg>');
  let calls=0;
  let target={kind:'video',key:'private-target'};
  const {dispatch}=fixture(db,{artworkRoot,artwork:()=>{calls++; throw Error('private URL');},artworkTarget:()=>target});
  assert.deepEqual(await dispatch('rec.artwork',{id:'https://example.invalid/private'}),{error:'invalid_request'});
  assert.deepEqual(await dispatch('rec.artwork',params),{error:'not_found'});
  await writeFile(file,Buffer.alloc(0));
  assert.deepEqual(await dispatch('rec.artwork',params),{error:'not_found'});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC','base64');
  const large=Buffer.from(png); large.writeUInt32BE(513,16);
  await writeFile(file,large);
  assert.deepEqual(await dispatch('rec.artwork',params),{error:'not_found'});
  await writeFile(file,png);
  const accepted=await dispatch('rec.artwork',params);
  assert.deepEqual(accepted,{...params,mime:'image/png',data:png.toString('base64')});
  assert.equal(calls,0);
  assert.deepEqual(await dispatch('rec.artwork',params),accepted);
  target=null;
  assert.deepEqual(await dispatch('rec.artwork',params),{error:'not_found'});
});
