import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { publicRequest, untilAbort } from './collector.mjs';
import { demand } from './document-wire.mjs';
import { audioKind, validateAudio } from './podcast-audio-format.mjs';

export const maxAudioBytes=536870912;
const retryCeilingMs=6*60*60*1000;
const spaceCodes=new Set(['ENOSPC','EDQUOT','EACCES','EROFS']);
const retry=(details={})=>Object.assign(new Error('Podcast audio unavailable'),{status:503,...details});
export const storageFailure=error=>error?.storage || spaceCodes.has(error?.code);
const strong=value=>typeof value==='string' && /^"[\x21\x23-\x7e]{0,510}"$/.test(value) ? value : '';
const digits=value=>typeof value==='string' && /^\d{1,15}$/.test(value) ? Number(value) : NaN;
function retryAfter(value,now) {
  const seconds=digits(value);
  const delay=Number.isFinite(seconds)?seconds*1000:Date.parse(value)-now;
  return Math.min(retryCeilingMs,Math.max(0,delay||0));
}

function inspect(result,partial,record,now) {
  const {status,headers:h={},url}=result;
  if ([408,425,429].includes(status) || status>=500) throw retry({delay:retryAfter(h['retry-after'],now),keep:true});
  const resume=partial?.url===url;
  if (status===416 && resume) throw retry();
  demand(status===200 || status===206,404);
  const type=h['content-type']?.split(';',1)[0].trim().toLowerCase();
  const kind=audioKind(record.mime);
  const etag=strong(h.etag);
  const encoding=h['content-encoding']?.trim().toLowerCase();
  demand(!encoding || encoding==='identity',404);
  // A matching 206 need not repeat the MIME headers of the retained 200.
  demand(kind && (!type || type==='application/octet-stream' || audioKind(type)===kind),404);
  const length=h['content-length']===undefined?null:digits(h['content-length']);
  demand(length===null || length>0 && length<=maxAudioBytes,404);
  if (status===200) {
    demand(h['content-range']===undefined,404);
    return {url,kind,etag,total:length,end:length,start:0};
  }
  const range=typeof h['content-range']==='string' && /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/.exec(h['content-range']);
  if (!resume || !etag || etag!==partial.etag || !range) throw retry();
  const [start,last,total]=range.slice(1).map(Number);
  if (!(start===partial.size && start<=last && last<total && total<=maxAudioBytes &&
    (partial.total===null || partial.total===total) && (length===null || length===last-start+1))) throw retry();
  return {url,kind,etag,total,end:last+1,start};
}

// @relation(RF-SW-REC-POD-003, scope=range_start, role=Implementation)
export async function acquire(record,{signal,resolve,get,now,path,partial,check,reset,install,room}) {
  try { await room(0,true,signal); }
  catch (error) {
    if (storageFailure(error)) throw retry({storage:true,beforeNetwork:true,keep:true});
    throw error;
  }
  check();
  const result=await publicRequest(record.url,url=>{
    check();
    return partial?.etag && partial.url===url ? {Range:`bytes=${partial.size}-`,'If-Range':partial.etag} : {};
  },{signal,resolve,get});
  const body=result.body ?? (Buffer.isBuffer(result.bytes)?[result.bytes]:null);
  let file,iterator;
  try {
    const plan=inspect(result,partial,record,now());
    demand(body,404);
    if (plan.start===0) {
      await reset();
      signal.throwIfAborted();
      file=await open(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
      partial={...plan,size:0,hash:createHash('sha256')};
      install(partial);
    } else {
      file=await open(path,constants.O_RDWR|constants.O_NOFOLLOW);
      demand((await file.stat()).size===partial.size,503);
      partial.total=plan.total;
    }
    iterator=body[Symbol.asyncIterator]?.() ?? body[Symbol.iterator]();
    let checkAt=partial.size;
    while (true) {
      let next;
      try { next=await untilAbort(signal,()=>iterator.next()); }
      catch (error) {
        signal.throwIfAborted();
        throw retry({keep:true,cause:error});
      }
      if (next.done) break;
      const chunk=next.value;
      demand(Buffer.isBuffer(chunk) || chunk instanceof Uint8Array,404);
      const end=partial.size+chunk.length;
      demand(end<=maxAudioBytes && (plan.end===null || end<=plan.end),404);
      const check=end>=checkAt;
      await room(chunk.length,check,signal);
      if (check) checkAt=end+4*1024*1024;
      // Account for the reserved bytes even if this write aborts or fails.
      const start=partial.size;
      partial.size=end;
      for(let written=0;written<chunk.length;) {
        const {bytesWritten}=await file.write(chunk,written,chunk.length-written,start+written);
        if (!bytesWritten) throw retry({storage:true});
        written+=bytesWritten;
      }
      partial.hash.update(chunk);
    }
    if (partial.total!==null && partial.size<partial.total) throw retry({keep:true});
    demand(partial.size>0,404);
    await validateAudio(file,partial.size,plan.kind,signal);
    await file.sync();
    const version=partial.hash.digest('hex');
    partial.hash=null;
    return {kind:plan.kind,version,size:partial.size};
  } finally {
    body?.destroy?.();
    if (iterator?.return) void Promise.resolve().then(()=>iterator.return()).catch(()=>{});
    await file?.close();
  }
}
// @relation(RF-SW-REC-POD-003, scope=range_end)
