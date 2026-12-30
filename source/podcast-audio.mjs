import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, opendir, rename, statfs as diskSpace, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { untilAbort } from './collector.mjs';
import { demand, identifier } from './document-wire.mjs';
import { audioKind, audioMime } from './podcast-audio-format.mjs';
import { acquire, maxAudioBytes, storageFailure } from './podcast-audio-transfer.mjs';

const maxChunk=196608, maxSessions=64, maxAttempts=4;
const baseKeys=['id','ref','offset','length','version'];
const sessionPattern=/^[A-Za-z0-9_-]{8,128}$/;
const completeName=/^([a-f0-9]{64})\.([a-f0-9]{64})\.([a-f0-9]{64})\.([a-z0-9]+)(?:\.([1-9][0-9]*))?\.audio$/;
const partialName=/^[a-f0-9]{64}\.[a-f0-9]{64}\.part$/;
const storageError=()=>Object.assign(new Error('Podcast storage unavailable'),{storage:true});
const fileKey=(id,ref)=>`${id}.${ref}`;
async function remove(path) {
  try { await unlink(path); } catch (error) { if (error.code!=='ENOENT') throw error; }
}

// @relation(RF-SW-REC-POD-002, RF-SW-REC-POD-003, scope=range_start, role=Implementation)
export function createPodcastAudio(db,{root,signal,now=Date.now,resolve,get,statfs=diskSpace,
  sessionTtlMs=300000,attemptMs=300000,concurrency=2,budgetBytes=4*1024**3,reserveBytes=256*1024**2}={}) {
  const stop=new AbortController();
  const stopped=signal ? AbortSignal.any([signal,stop.signal]) : stop.signal;
  const entries=new Map(), jobs=new Set(), reads=new Set();
  let used=0, sessions=0, opening, stepping, closing;

  function entryFor(id,ref) {
    const key=fileKey(id,ref);
    if (!entries.has(key)) entries.set(key,{key,id,ref,path:join(root,`${key}.part`),pins:new Map(),readers:0,attempts:0});
    return entries.get(key);
  }
  function current(entry) {
    const record=db.podcastAudio(entry.id);
    return record?.ref===entry.ref ? record : null;
  }
  const automatic=record=>Boolean(record?.active && record.eligible && !record.suppressed);
  const retained=record=>Boolean(record?.active && (record.eligible || record.expiresAt>now()));
  const sameLifetime=(entry,record)=>record && entry.generation===record.generation;
  function expirePins(entry) {
    const at=now();
    for (const [session,until] of entry.pins) if (until<=at) unpin(entry,session);
  }
  function unpin(entry,session) { if (entry?.pins.delete(session)) sessions--; }
  function pin(entry,session) {
    if (!entry.pins.has(session)) { demand(sessions<maxSessions,503); sessions++; }
    entry.pins.set(session,now()+sessionTtlMs);
  }
  function mayAcquire(entry,record) {
    expirePins(entry);
    return !stopped.aborted && record && (automatic(record) || entry.pins.size>0);
  }

  async function recover() {
    const dir=await opendir(root);
    for await (const item of dir) {
      const path=join(root,item.name);
      if (partialName.test(item.name)) { await remove(path); continue; }
      const match=completeName.exec(item.name);
      if (!match) continue;
      const [,id,ref,version,kind,savedGeneration='0']=match;
      const generation=Number(savedGeneration);
      const record=db.podcastAudio(id);
      const s=await lstat(path);
      const key=fileKey(id,ref);
      if (record?.ref!==ref || !retained(record) || record.generation!==generation || kind!==audioKind(record.mime) || !s.isFile() ||
        (s.mode&0o077) || s.uid!==process.getuid() || !s.size || s.size>maxAudioBytes ||
        used+s.size>budgetBytes || entries.has(key)) {
        await remove(path); continue;
      }
      Object.assign(entryFor(id,ref),{generation,file:{path,version,kind,size:s.size}});
      used+=s.size;
    }
  }
  const openCache=()=>opening ??= recover().catch(error=>{
    // No request or acquisition can use a partially read cache index.
    entries.clear(); used=0; opening=null;
    throw error;
  });

  async function dropPartial(entry) {
    if (!entry.partial) return;
    await remove(entry.path);
    used-=entry.partial.size;
    entry.partial=null;
  }
  function prune(entry) {
    if (entry.cleaning) return entry.cleaning;
    const record=current(entry), currentLifetime=sameLifetime(entry,record);
    const wanted=mayAcquire(entry,record) && currentLifetime;
    if (!wanted) entry.controller?.abort();
    if (entry.running) return;
    if (!wanted) {
      entry.failure=null; entry.attempts=0; entry.pressure=0;
    }
    if (entry.file && (!retained(record) || !currentLifetime) && !entry.pins.size) entry.file.discard=true;
    const dropPart=entry.partial && (!wanted || entry.dropPart);
    const dropFile=entry.file?.discard && !entry.readers;
    if (!dropPart && !dropFile) return;
    entry.cleaning=(async()=>{
      if (dropPart) await dropPartial(entry);
      if (dropFile) {
        await remove(entry.file.path);
        used-=entry.file.size;
        entry.file=null;
      }
    })().finally(()=>{entry.cleaning=null;});
    return entry.cleaning;
  }
  function forget(entry) {
    if (!entry.file && !entry.partial && !entry.running && !entry.pins.size && !entry.failure && !entry.cleaning)
      entries.delete(entry.key);
  }

  // No publisher traffic when statfs is unavailable or the reserved floor is
  // already reached. Charge bytes synchronously before yielding to disk I/O.
  async function room(amount,check,signal) {
    if (check) {
      let space;
      try { space=await untilAbort(signal,()=>statfs(root)); }
      catch { signal.throwIfAborted(); throw storageError(); }
      if (!(space.bavail*space.bsize>=reserveBytes+amount)) throw storageError();
    }
    signal.throwIfAborted();
    if (used+amount>budgetBytes || !amount && used>=budgetBytes) throw storageError();
    used+=amount;
  }
  function start(entry,record) {
    if (jobs.size>=concurrency || entry.file || entry.running || entry.cleaning || entry.dropPart && entry.partial ||
      entry.failure?.retryAt>now() || !mayAcquire(entry,record)) return;
    entry.running=true;
    entry.generation=record.generation;
    const controller=entry.controller=new AbortController();
    const attempt=AbortSignal.any([stopped,controller.signal,AbortSignal.timeout(attemptMs)]);
    const wanted=()=>{
      const record=current(entry);
      return sameLifetime(entry,record) && mayAcquire(entry,record);
    };
    const check=()=>{
      if (!wanted()) controller.abort();
      attempt.throwIfAborted();
    };
    const task=(async()=>{
      try {
        const result=await acquire(record,{signal:attempt,resolve,get,now,path:entry.path,partial:entry.partial,check,
          reset:()=>dropPartial(entry),install:value=>{entry.partial=value;entry.dropPart=false;},room});
        check();
        // Keep pre-upgrade filenames valid until a placement changes.
        const generation=entry.generation ? `.${entry.generation}` : '';
        const path=join(root,`${entry.key}.${result.version}.${result.kind}${generation}.audio`);
        await rename(entry.path,path);
        // Commit visibility only after the rename and a new library lookup.
        entry.file={...result,path,discard:attempt.aborted || !wanted()};
        entry.partial=null; entry.attempts=0; entry.pressure=0; entry.failure=null;
      } catch (error) {
        if (controller.signal.aborted || stopped.aborted) {
          entry.dropPart=true; entry.attempts=0; entry.pressure=0; entry.failure=null;
          return;
        }
        const unavailable=error?.status===404 || error?.status===400;
        // Local preflight can retry while waiting for space without spending a
        // publisher attempt. Failures after contacting the publisher are bounded.
        if (error?.beforeNetwork) entry.pressure=Math.min((entry.pressure??0)+1,7);
        else { entry.attempts++; entry.pressure=0; }
        const terminal=unavailable || entry.attempts>=maxAttempts;
        entry.dropPart=terminal || !entry.partial?.size || !entry.partial.etag || !entry.partial.hash ||
          !(error?.keep || attempt.aborted && !storageFailure(error));
        const backoff=1000*2**Math.max(0,entry.attempts-1,entry.pressure-1);
        entry.failure={status:unavailable?404:503,retryAt:terminal?Infinity:now()+Math.max(error?.delay??0,backoff)};
      } finally {
        entry.running=false; entry.controller=null;
        await prune(entry);
      }
    })();
    jobs.add(task);
    // A cleanup error is retried by the next step; never reject an RPC with a
    // publisher URL or leave a detached task rejection.
    void task.finally(()=>jobs.delete(task)).catch(()=>{});
  }

  async function tick() {
    if (stopped.aborted) return;
    await openCache();
    for (const entry of entries.values()) {
      await prune(entry)?.catch(()=>{});
      forget(entry);
      if (entry.pins.size) start(entry,current(entry));
    }
    for (const record of db.podcastCandidates()) {
      if (jobs.size>=concurrency || stopped.aborted) break;
      if (!automatic(record) || !identifier(record.id) || !identifier(record.ref) || !audioKind(record.mime)) continue;
      const entry=entryFor(record.id,record.ref);
      start(entry,current(entry));
    }
  }
  const step=()=>stepping ??= tick().finally(()=>{stepping=null;});

  async function chunk(entry,params,play,deliverySignal) {
    const {offset,length,version,session}=params;
    const file=entry.file;
    demand(!version || version===file.version,409);
    demand(offset<file.size,416);
    if (play) pin(entry,session);
    entry.readers++;
    try {
      try {
        const handle=await open(file.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
        const bytes=Buffer.allocUnsafe(Math.min(length,file.size-offset));
        try {
          for(let got=0;got<bytes.length;) {
            demand(!stopped.aborted && !deliverySignal?.aborted,503);
            const {bytesRead}=await handle.read(bytes,got,bytes.length-got,offset+got);
            if (!bytesRead) { file.discard=true; demand(false,503); }
            got+=bytesRead;
          }
        } finally { await handle.close(); }
        demand(!stopped.aborted && !deliverySignal?.aborted,503);
        const record=current(entry);
        demand(record,409);
        expirePins(entry);
        demand(play ? entry.pins.has(session) : retained(record) && sameLifetime(entry,record),404);
        return {id:entry.id,ref:entry.ref,offset,total:file.size,version:file.version,
          mime:audioMime(file.kind),data:bytes.toString('base64')};
      } catch (error) {
        if (error.status) throw error;
        file.discard=true;
        demand(false,503);
      }
    } finally { entry.readers--; }
  }

  async function request(method,p,deliverySignal) {
    const play=method==='rec.play', release=play && p?.release===true;
    const allowed=release ? ['id','ref','session','release'] : play ? [...baseKeys,'session'] : baseKeys;
    demand((play || method==='rec.audio') && p && typeof p==='object' && !Array.isArray(p) &&
      identifier(p.id) && identifier(p.ref) && Object.keys(p).every(k=>allowed.includes(k)) &&
      (!play || typeof p.session==='string' && sessionPattern.test(p.session)),404);
    if (!release) demand(Number.isSafeInteger(p.offset) && p.offset>=0 && p.offset<maxAudioBytes && Number.isSafeInteger(p.length) &&
      p.length>=1 && p.length<=maxChunk && (identifier(p.version) || p.offset===0 && p.version===''),416);
    demand(!stopped.aborted && !deliverySignal?.aborted,503);
    await openCache().catch(()=>demand(false,503));
    demand(!stopped.aborted && !deliverySignal?.aborted,503);
    const {id,ref,session}=p;
    let entry=entries.get(fileKey(id,ref));
    if (release) {
      unpin(entry,session);
      if (entry) { await prune(entry)?.catch(()=>{}); forget(entry); }
      return {id,ref,session,released:true};
    }
    const record=db.podcastAudio(id);
    demand(record,404);
    demand(record.ref===ref,409);
    demand(audioKind(record.mime),404);
    if (!play) demand(retained(record),404);
    if (entry) expirePins(entry);
    // Never repin an expired historical file after its last session lapsed,
    // or resume a partial belonging to a former placement.
    if (entry && (!retained(record) || !sameLifetime(entry,record))) void prune(entry)?.catch(()=>{});
    if (entry?.file && !entry.file.discard && !entry.cleaning && (play || sameLifetime(entry,record))) {
      const operation=chunk(entry,p,play,deliverySignal);
      reads.add(operation);
      try { return await operation; } finally { reads.delete(operation); }
    }
    if (!play) demand(automatic(record),404);
    // GET observes state only. Explicit POST can attach to or start a job.
    if (entry?.failure) demand(play && entry.failure.retryAt<=now() || entry.running,entry.failure.status);
    if (play) {
      entry ??= entryFor(id,ref);
      pin(entry,session);
      start(entry,record);
    }
    return {id,ref,pending:true};
  }

  function close() {
    stop.abort();
    return closing ??= (async()=>{
      await Promise.allSettled([opening,stepping]);
      await Promise.allSettled([...jobs,...reads]);
      for (const entry of entries.values()) {
        entry.pins.clear();
        await prune(entry)?.catch(()=>{});
      }
      entries.clear(); sessions=0;
    })();
  }
  async function storage(basis) {
    await openCache();
    const saved=[...entries.values()].filter(e=>e.file && !e.file.discard && !e.cleaning);
    const revisions=saved.map(e=>e.key+':'+e.file.version).sort();
    const current=createHash('sha256').update(JSON.stringify(revisions)).digest('hex');
    if (basis===undefined) return {bytes:saved.reduce((n,e)=>n+e.file.size,0),basis:current};
    demand(current===basis,409);
    for (const e of saved) {
      expirePins(e);
      demand(!e.pins.size && !e.readers && !e.running,409);
    }
    // Suppression is local to this server copy, not a change to read state
    // or to the retention policy for already downloaded clients.
    for (const e of saved) db.podcasts.suppress(e);
    for (const e of saved) e.file.discard=true;
    for (const e of saved) { await prune(e); forget(e); }
    return storage();
  }
  return {step,close,request,storage};
}
// @relation(RF-SW-REC-POD-002, RF-SW-REC-POD-003, scope=range_end)
