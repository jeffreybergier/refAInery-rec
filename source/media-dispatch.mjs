import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { demand, mediaKinds as K } from './library.mjs';

const prefix={playlist:'ytp_',video:'ytv_',entry:'yte_',job:'rcj_',representation:'rcf_',artwork:'rca_',history:'rch_',revision:'rv_'};
const hex=/^[a-f0-9]{64}$/;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const integer=n=>Number.isSafeInteger(n) && n>=0;
const timestamp=n=>n==null ? null : new Date(n).toISOString();
const encode=(kind,id)=>id==null ? null : prefix[kind]+id;
function decode(kind,value) {
  demand(typeof value==='string' && value.startsWith(prefix[kind]) && hex.test(value.slice(prefix[kind].length)));
  return value.slice(prefix[kind].length);
}
function shape(obj,keys) {
  demand(obj!==null && typeof obj==='object' && !Array.isArray(obj) &&
    Object.keys(obj).length===keys.length && keys.every(key=>Object.hasOwn(obj,key)));
}
const syncFailure={auth_missing:'missing_credentials',auth_invalid:'invalid_credentials',auth_expired:'expired_credentials',
  auth_rejected:'rejected_credentials',dependency_missing:'extractor_missing',throttled:'throttled',network:'network',pagination:'pagination'};
const jobFailure={unavailable:'unavailable',no_compatible_source:'unavailable',invalid_output:'invalid_media',processing:'invalid_media',
  no_space:'no_space',interrupted:'interrupted',auth_missing:'blocked',auth_invalid:'blocked',auth_expired:'blocked',
  auth_rejected:'blocked',throttled:'blocked',dependency_missing:'blocked'};
const failure=(value,map,fallback)=>value===null ? null : (Object.hasOwn(map,value.code) ? map[value.code] : fallback);
const syncState=sync=>sync.state==='idle' ? 'never' : sync.state==='incomplete' ? (sync.retryPending ? 'backoff' : 'failed') : sync.state;
const viewRow=view=>({version:view?.version ?? 0,viewed:view?.viewed ?? false,completed:view?.completed ?? false,positionMs:view?.bookmarkMs ?? null});
const fileRow=rep=>rep && {id:encode('representation',rep.id),revision:encode('revision',rep.revision),total:rep.bytes,mime:rep.mime};
const windowMs=300000;
const pageLimit=64, byteLimit=262144;
const currentAsOf=`NOT EXISTS (SELECT 1 FROM media_changes n WHERE n.kind=c.kind AND n.id=c.id AND n.seq>c.seq AND n.seq<=?)`;

// @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-010, scope=range_start, role=Implementation)
function catalogPages({db,now},catalog,library,snapshotReady) {
  const live=new Map(), secret=randomBytes(32);
  const head=db.prepare('SELECT coalesce(max(seq),0) AS seq FROM media_changes');
  const byId=db.prepare('SELECT data FROM media_changes WHERE kind=? AND id=? AND seq<=? ORDER BY seq DESC LIMIT 1');
  const byVideo=db.prepare('SELECT data FROM media_changes WHERE kind=? AND group_id=? AND seq<=? ORDER BY seq DESC LIMIT 1');
  const page=db.prepare(`SELECT kind,id,group_id,ordinal,data FROM media_changes c
    WHERE (kind,group_id,ordinal,id)>(?,?,?,?) AND kind BETWEEN ${K.job} AND ${K.entry} AND seq<=? AND data IS NOT NULL
    AND ${currentAsOf} ORDER BY kind,group_id,ordinal,id LIMIT ${pageLimit+1}`);
  const copies=db.prepare(`SELECT count(*) AS count FROM media_changes c WHERE kind=${K.entry} AND group_id=?
    AND seq<=? AND data IS NOT NULL AND ${currentAsOf} AND (
      SELECT data FROM media_changes r WHERE r.kind=${K.representation} AND r.group_id=json_extract(c.data,'$.videoId')
      AND r.seq<=? ORDER BY r.seq DESC LIMIT 1) IS NOT NULL`);
  const unpack=row=>row?.data ? JSON.parse(row.data) : null;
  const token=body=>createHmac('sha256',secret).update(body).digest('base64url');
  const prune=at=>{ for (const [key,snapshot] of live) if (snapshot.expires<=at) live.delete(key); };
  function encodeRow(kind,r,snapshot) {
    const {mark,sync}=snapshot;
    switch (kind) {
      case K.job: return {type:'status',kind:'job',id:encode('job',r.id),videoId:encode('video',r.videoId),
        state:r.state,bytes:r.transferredBytes,total:r.totalBytes,etaSeconds:r.etaMs===null ? null : Math.ceil(r.etaMs/1000),
        failure:failure(r.failure,jobFailure,'provider_failed'),updatedAt:timestamp(r.updatedAt)};
      case K.history: return {type:'status',kind:'history',id:encode('history',r.id),videoId:encode('video',r.videoId),
        playedAt:timestamp(r.startedAt),completed:r.completedAt!==null};
      case K.playlist: return {type:'playlist',id:encode('playlist',r.id),kind:r.kind,title:r.title,artworkId:encode('artwork',r.artworkId),
        entryCount:r.entryCount,downloadedCount:copies.get(r.id,mark,mark,mark).count,
        syncState:sync.state==='current' ? 'current' : sync.lastSuccessAt===null ? 'unconfirmed' : 'stale'};
      case K.video: return {type:'video',id:encode('video',r.id),title:r.title,channel:r.channel,durationMs:r.durationMs || null,
        publishedAt:typeof r.publishedAt==='string' ? r.publishedAt : timestamp(r.publishedAt),artworkId:encode('artwork',r.artworkId),
        availability:r.availability,file:fileRow(unpack(byVideo.get(K.representation,r.id,mark))),
        view:viewRow(unpack(byId.get(K.viewing,r.id,mark)))};
      case K.entry: return {type:'entry',id:encode('entry',r.id),playlistId:encode('playlist',r.playlistId),ordinal:r.ordinal,
        videoId:encode('video',r.videoId),availability:r.availability,title:r.title};
    }
  }
  function render(cursor,key,snapshot,after) {
    const rows=cursor===null ? [snapshot.sync] : [];
    const result={cursor,next:null,rows};
    // Reserve space for the largest continuation even on a terminal page.
    let size=Buffer.byteLength(JSON.stringify(result))+256;
    let last=after, more=false;
    for (const row of page.all(...after,snapshot.mark,snapshot.mark)) {
      if (rows.length===pageLimit) { more=true; break; }
      const value=encodeRow(row.kind,JSON.parse(row.data),snapshot);
      const added=Buffer.byteLength(JSON.stringify(value))+1;
      if (size+added>byteLimit) { more=true; break; }
      rows.push(value); size+=added;
      last=[row.kind,row.group_id,row.ordinal,row.id];
    }
    if (more) {
      demand(rows.length>0,503);
      // Base64url of the two fixed-width binary IDs keeps the authenticated
      // keyset token below its wire length bound.
      const [kind,group,ordinal,id]=last;
      const body=[key,kind,Buffer.from(group,'hex').toString('base64url'),ordinal,
        Buffer.from(id,'hex').toString('base64url')].join('-');
      result.next=`${body}-${token(body)}`;
    }
    return result;
  }
  return async cursor=>{
    if (cursor===null) {
      const usage=await library.usage();
      demand(snapshotReady(),503);
      const mark=head.get().seq;
      const sync=unpack(byId.get(K['youtube-sync'],'youtube',mark)) ?? catalog.status();
      const key=randomBytes(16).toString('hex'), at=now();
      const snapshot={mark,expires:at+windowMs,sync:{type:'status',kind:'sync',state:syncState(sync),
        lastAttemptAt:timestamp(sync.lastAttemptAt),lastSuccessAt:timestamp(sync.lastSuccessAt),
        nextEligibleAt:timestamp(sync.nextEligibleAt),failure:failure(sync.lastFailure,syncFailure,'extraction_failed'),
        historyEpoch:unpack(byId.get(K['history-generation'],'history',mark))?.generation ?? 0,
        completeBytes:usage.completedBytes,incompleteBytes:usage.incompleteBytes}};
      const result=render(null,key,snapshot,[K['youtube-sync'],'',0,'']);
      prune(at);
      if (result.next) {
        if (live.size===8) live.delete(live.keys().next().value);
        live.set(key,snapshot);
      }
      return result;
    }
    demand(typeof cursor==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(cursor));
    const match=/^([0-9a-f]{32})-([1-5])-([A-Za-z0-9_-]{43})-(0|[1-9][0-9]{0,15})-([A-Za-z0-9_-]{43})-([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match) return {error:'snapshot_expired'};
    const [,key,tag,group,ordinal,id,signature]=match;
    prune(now());
    const snapshot=live.get(key);
    const asHex=str=>Buffer.from(str,'base64url').toString('hex');
    const expected=token(cursor.slice(0,-44));
    if (!snapshot || !timingSafeEqual(Buffer.from(expected),Buffer.from(signature))) return {error:'snapshot_expired'};
    return render(cursor,key,snapshot,[Number(tag),asHex(group),Number(ordinal),asHex(id)]);
  };
}
// @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-010, scope=range_end)

const jobActions=['pause','resume','cancel','retry'];
const targets={download:'video',playlist:'playlist',pause:'job',resume:'job',cancel:'job',retry:'job',remove:'representation',
  view:'video',forget:'history',refresh:null,clear:null};
const extras={remove:['revision'],view:['event','playId','baseVersion','historyEpoch','positionMs','durationMs'],
  clear:['historyEpoch'],forget:['historyEpoch']};
function command(p) {
  demand(p && typeof p.action==='string' && Object.hasOwn(targets,p.action));
  const {action,operationId,id}=p;
  const keys=['operationId','action','id',...(extras[action] ?? [])];
  shape(p,keys);
  demand(typeof operationId==='string' && uuid.test(operationId));
  const kind=targets[action];
  if (kind===null) demand(id===null);
  const target=kind===null ? null : decode(kind,id);
  if (action==='remove') decode('revision',p.revision);
  if (keys.includes('historyEpoch')) demand(integer(p.historyEpoch));
  if (action==='view') {
    demand(['start','progress','complete'].includes(p.event) && typeof p.playId==='string' && uuid.test(p.playId) &&
      (p.event!=='start' || p.playId===operationId) && integer(p.baseVersion) && integer(p.positionMs) &&
      (p.durationMs===null || integer(p.durationMs) && p.durationMs>0));
  }
  return {target,payload:JSON.stringify({method:'rec.control',params:Object.fromEntries(keys.map(k=>[k,p[k]]))})};
}

// @relation(RF-SW-MEDIA-REC-014, RF-SW-MEDIA-REC-017, RF-SW-MEDIA-REC-027, scope=range_start, role=Implementation)
function commands({db,atomic,now},{catalog,acquisition,library,viewing,onCommand=()=>{}}) {
  const old=db.prepare('SELECT payload,result FROM media_receipts WHERE op=?');
  const save=db.prepare('INSERT INTO media_receipts VALUES(?,?,?)');
  const head=db.prepare('SELECT coalesce(max(seq),0) AS seq FROM media_changes');
  const previousJob=db.prepare(`SELECT 1 FROM media_changes WHERE kind=${K.job} AND id=? AND seq<=? LIMIT 1`);
  return (p,signal)=>{
    const {target,payload}=command(p);
    const {operationId,action,id}=p;
    signal?.throwIfAborted();
    let fresh=false;
    const result=atomic(()=>{
      const existing=old.get(operationId);
      if (existing) return existing.payload===payload ? JSON.parse(existing.result) : {error:'operation_conflict'};
      const reply={operationId,action,id,outcome:'accepted',jobId:null,viewVersion:null,historyEpoch:null};
      if (action==='refresh') {
        const {sync}=catalog.requestRefresh();
        if (sync.state==='blocked' || sync.state==='incomplete' && sync.nextEligibleAt>now()) reply.outcome='deferred';
        else if (sync.state==='refreshing') reply.outcome='unchanged';
      } else if (action==='download' || action==='playlist') {
        const before=head.get().seq;
        const {entries}=acquisition.accept({target:{kind:targets[action],id:target}});
        if (action==='download') reply.jobId=encode('job',entries[0]?.jobId);
        if (!entries.some(entry=>entry.jobId && !previousJob.get(entry.jobId,before))) reply.outcome='unchanged';
      } else if (jobActions.includes(action)) {
        const {job,changed}=acquisition.control({jobId:target,action});
        reply.jobId=encode('job',job.id); if (!changed) reply.outcome='unchanged';
      } else if (action==='remove') {
        library.remove({representationId:target,revision:decode('revision',p.revision)});
      } else if (action==='view') {
        const {event,playId,positionMs,durationMs,baseVersion,historyEpoch:generation}=p;
        const result=viewing.apply({videoId:target,baseVersion,generation,event,playId,positionMs,durationMs});
        reply.viewVersion=result.viewing.version; reply.historyEpoch=result.generation;
      } else {
        const result=action==='forget' ? viewing.removeHistory({id:target,generation:p.historyEpoch}) :
          viewing.clearHistory({generation:p.historyEpoch});
        reply.historyEpoch=result.generation;
      }
      save.run(operationId,payload,JSON.stringify(reply));
      fresh=true;
      return reply;
    });
    if (fresh) onCommand(action,result.outcome);
    return result;
  };
}
// @relation(RF-SW-MEDIA-REC-014, RF-SW-MEDIA-REC-017, RF-SW-MEDIA-REC-027, scope=range_end)

const artLimit=262144;
function rasterMime(b) {
  if (!Buffer.isBuffer(b) || b.length>artLimit) return null;
  const bounded=(w,h)=>w>0 && h>0 && w<=512 && h<=512;
  if (b.length>=45 && b.subarray(0,8).toString('hex')==='89504e470d0a1a0a' && b.readUInt32BE(8)===13 &&
      b.toString('ascii',12,16)==='IHDR' && b.subarray(-12).toString('hex')==='0000000049454e44ae426082' &&
      bounded(b.readUInt32BE(16),b.readUInt32BE(20))) return 'image/png';
  if (b.length>=12 && b.readUInt16BE(0)===0xffd8 && b.readUInt16BE(b.length-2)===0xffd9) {
    for (let i=2;i+9<b.length && b[i]===255;) {
      const tag=b[i+1], n=b.readUInt16BE(i+2);
      if (n<2 || i+2+n>b.length) break;
      if ([192,193,194].includes(tag) && n>=8 && bounded(b.readUInt16BE(i+5),b.readUInt16BE(i+7))) return 'image/jpeg';
      if (tag===218) break;
      i+=2+n;
    }
  }
  return null;
}
async function cachedRaster(path,signal) {
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=await fd.stat();
    demand(st.isFile() && st.size>0 && st.size<=artLimit,404);
    const bytes=Buffer.alloc(st.size);
    for (let n=0;n<bytes.length;) {
      signal?.throwIfAborted();
      const {bytesRead}=await fd.read(bytes,n,bytes.length-n,n);
      demand(bytesRead>0,404); n+=bytesRead;
    }
    const mime=rasterMime(bytes);
    demand(mime,404);
    return {mime,data:bytes.toString('base64')};
  } finally { await fd.close(); }
}

// @relation(RF-SW-MEDIA-REC-025, scope=range_start, role=Implementation)
async function artwork({catalog,provider,artworkRoot},id,signal) {
  const privateId=decode('artwork',id), path=join(artworkRoot,privateId);
  try {
    const target=catalog.artworkTarget(privateId);
    demand(target,404);
    const reply=async()=>{
      const cached=await cachedRaster(path,signal);
      signal?.throwIfAborted();
      demand(catalog.artworkTarget(privateId),404);
      return {id,...cached};
    };
    try { return await reply(); }
    catch (e) { if (e.code!=='ENOENT') throw e; }
    const {mime,bytes}=await provider.artwork({...target,signal});
    demand(mime && rasterMime(bytes)===mime,404);
    signal?.throwIfAborted();
    const staged=join(artworkRoot,`.pending-${randomBytes(16).toString('hex')}`);
    try {
      await writeFile(staged,bytes,{flag:'wx',mode:0o600,signal});
      try { await link(staged,path); } catch (e) { if (e.code!=='EEXIST') throw e; }
    } finally { await unlink(staged).catch(()=>{}); }
    return await reply();
  } catch { return {error:'not_found'}; }
}
// @relation(RF-SW-MEDIA-REC-025, scope=range_end)

export const isMediaMethod=method=>['rec.catalog','rec.artwork','rec.control','rec.file'].includes(method);
export function createMediaDispatch({ctx,...services}) {
  const {library,catalog,snapshotReady=()=>true}=services;
  const catalogPage=catalogPages(ctx,catalog,library,snapshotReady);
  const control=commands(ctx,services);
  // HELM devices multiplex through one REC peer. Share a cache miss, but
  // never let an aborted peer's request own a new connection's response.
  const loadingArtwork=new Map();
  async function readArtwork(id,signal) {
    const pending=loadingArtwork.get(id);
    if (pending && pending.signal===signal) return pending.result;
    const result=artwork(services,id,signal);
    loadingArtwork.set(id,{signal,result});
    try { return await result; }
    finally { if (loadingArtwork.get(id)?.result===result) loadingArtwork.delete(id); }
  }
  return async (method,p,signal)=>{
    try {
      signal?.throwIfAborted();
      switch (method) {
        case 'rec.catalog': shape(p,['cursor']); return await catalogPage(p.cursor);
        case 'rec.artwork': shape(p,['id']); return await readArtwork(p.id,signal);
        case 'rec.control': return control(p,signal);
        case 'rec.file': {
          shape(p,['id','revision','offset','length']);
          const {id,revision,offset,length}=p;
          const representationId=decode('representation',id);
          const opaqueRevision=decode('revision',revision);
          try {
            const {rep,bytes}=await library.read({representationId,revision:opaqueRevision,offset,length,signal});
            return {id,revision,offset,total:rep.bytes,data:bytes.toString('base64')};
          } catch (e) {
            if (e.status!==416) throw e;
            const rep=library.stat(representationId);
            return rep?.revision===opaqueRevision ? {error:'invalid_range',total:rep.bytes} : {error:'invalid_range'};
          }
        }
        default: return {error:'not_found'};
      }
    } catch (e) {
      const error=e.status===400 ? 'invalid_request' : e.status===404 ? 'not_found' : e.status===409 ?
        (e.code==='stale_view' ? 'stale_view' : e.code==='stale_revision' ? 'stale_revision' : 'invalid_state') : 'rec_unavailable';
      return {error};
    }
  };
}
