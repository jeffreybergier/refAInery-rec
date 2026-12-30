import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { demand } from './library.mjs';

const hex=/^[a-f0-9]{64}$/;
const profile='youtube-mp4-720-v1';
const repId=videoId=>createHash('sha256').update(JSON.stringify(['rec','representation',videoId,profile])).digest('hex');
const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;
const error=(status,code)=>Object.assign(new Error('REC media request rejected'),{status,code});
const validSize=n=>Number.isSafeInteger(n) && n>0;
async function digest(fd) {
  const hash=createHash('sha256');
  let count=0;
  for await (const chunk of fd.createReadStream({start:0,autoClose:false})) { hash.update(chunk); count+=chunk.length; }
  return {sha:hash.digest('hex'),count};
}
async function directorySync(dir) {
  const fd=await open(dir,flags|constants.O_DIRECTORY);
  try { await fd.sync(); } finally { await fd.close(); }
}
async function diskBytes(dir,recursive) {
  let total=0;
  try {
    for await (const ent of await opendir(dir)) {
      const path=join(dir,ent.name);
      try {
        const st=await lstat(path);
        if (st.isFile()) total+=st.size;
        else if (recursive && st.isDirectory()) total+=await diskBytes(path,true);
      } catch (e) { if (e.code!=='ENOENT') throw e; }
    }
  } catch (e) { if (e.code!=='ENOENT') throw e; }
  return total;
}

export function migrate(db,fromVersion) {
  if (fromVersion===1) return;
  if (fromVersion!==0) throw Error('Unsupported media library schema');
  db.exec(`CREATE TABLE media_rep(id TEXT PRIMARY KEY,videoId TEXT NOT NULL UNIQUE,
    revision TEXT NOT NULL, bytes INTEGER NOT NULL,durationMs INTEGER NOT NULL,completedAt INTEGER NOT NULL,
    backing TEXT NOT NULL UNIQUE,sha TEXT NOT NULL);`);
}

// @relation(RF-SW-MEDIA-REC-016, RF-SW-MEDIA-REC-017, RF-SW-MEDIA-REC-018, RF-SW-MEDIA-REC-019, scope=range_start, role=Implementation)
export function createMediaLibrary({db,atomic,now,project},{completedRoot,workRoot}) {
  const byId=db.prepare('SELECT * FROM media_rep WHERE id=?');
  const byVideo=db.prepare('SELECT * FROM media_rep WHERE videoId=?');
  const referenced=db.prepare('SELECT 1 FROM media_rep WHERE backing=?');
  const insert=db.prepare('INSERT INTO media_rep VALUES(?,?,?,?,?,?,?,?)');
  const deleteRow=db.prepare('DELETE FROM media_rep WHERE id=? AND revision=?');
  const representation=row=>{
    if (!row) return null;
    const {id,videoId,revision,bytes,durationMs,completedAt}=row;
    return {id,videoId,profile,revision,mime:'video/mp4',bytes,durationMs,completedAt};
  };
  const discard=async backing=>{
    await unlink(join(completedRoot,backing));
    await directorySync(completedRoot);
  };
  const tombstone=row=>{
    if (deleteRow.run(row.id,row.revision).changes) project('representation',row.id,null);
  };
  let reads=0;

  async function recover() {
    // Page through committed rows; no file hashing or directory walk holds a
    // transaction. Deny visibility of a damaged revision before discarding it.
    const page=db.prepare('SELECT * FROM media_rep WHERE id>? ORDER BY id LIMIT 32');
    for (let after='';;) {
      const rows=page.all(after);
      if (!rows.length) break;
      for (const row of rows) {
        let valid=false;
        try {
          demand(hex.test(row.backing));
          const fd=await open(join(completedRoot,row.backing),flags);
          try {
            const st=await fd.stat();
            valid=st.isFile() && st.size===row.bytes && (await digest(fd)).sha===row.sha;
          } finally { await fd.close(); }
        } catch (e) {
          if (!['ENOENT','ELOOP'].includes(e.code) && e.status!==400) throw e;
        }
        if (!valid) atomic(()=>tombstone(row));
      }
      after=rows.at(-1).id;
    }
    for await (const ent of await opendir(completedRoot)) {
      if (hex.test(ent.name) && !ent.isDirectory() && !referenced.get(ent.name)) {
        try { await discard(ent.name); } catch (e) { if (e.code!=='ENOENT') throw e; }
      }
    }
  }

  async function publish({videoId,file,durationMs,commitJob}) {
    demand(typeof videoId==='string' && hex.test(videoId) && validSize(durationMs));
    const workDir=dirname(file);
    demand(hex.test(relative(workRoot,workDir)) && file===join(workDir,'result.mp4'));
    const parent=await lstat(workDir);
    demand(parent.isDirectory() && parent.uid===process.getuid());
    const backing=randomBytes(32).toString('hex'), target=join(completedRoot,backing);
    let promoted=false, keep=false;
    try {
      const fd=await open(file,flags);
      let bytes,sha;
      try {
        const before=await fd.stat();
        demand(before.isFile() && before.uid===process.getuid() && before.nlink===1 && validSize(before.size));
        ({sha,count:bytes}=await digest(fd));
        await fd.sync();
        const after=await lstat(file);
        demand(bytes===before.size && after.ino===before.ino && after.dev===before.dev &&
          after.nlink===1 && after.size===before.size && after.mtimeMs===before.mtimeMs);
        // A hard link is an atomic, exclusive promotion on the same FS. The
        // source is a closed, validated result from the operating worker.
        await link(file,target); promoted=true;
        await directorySync(completedRoot);
        await unlink(file);
      } finally { await fd.close(); }
      const id=repId(videoId), revision=randomBytes(32).toString('hex'), completedAt=now();
      const rep=atomic(()=>{
        const existing=byVideo.get(videoId);
        const value=representation(existing ?? {id,videoId,revision,bytes,durationMs,completedAt});
        commitJob(value);
        if (!existing) {
          insert.run(id,videoId,revision,bytes,durationMs,completedAt,backing,sha);
          project('representation',id,value);
        }
        return value;
      });
      keep=rep.revision===revision;
      return rep;
    } finally {
      if (promoted && !keep) await discard(backing).catch(()=>{});
    }
  }

  function select(id,revision) {
    const row=byId.get(id);
    if (!row) throw error(404,'not_found');
    if (row.revision!==revision) throw error(409,'stale_revision');
    return row;
  }
  function remove({representationId,revision}) {
    demand(db.isTransaction);
    const row=select(representationId,revision);
    tombstone(row);
    // A receipt failure can still roll back this removal. Only unlink after
    // the enclosing synchronous transaction and only if no row refers to it.
    queueMicrotask(()=>{
      try { if (!referenced.get(row.backing)) void discard(row.backing).catch(()=>{}); }
      catch { /* DB may be closed: startup recovery handles pending deletion. */ }
    });
    return {removed:true};
  }
  async function read({representationId,revision,offset,length,signal}) {
    signal?.throwIfAborted();
    const row=select(representationId,revision);
    if (!Number.isSafeInteger(offset) || offset<0 || offset>=row.bytes || !validSize(length) ||
        length>65536 || length>row.bytes-offset) throw Object.assign(error(416,'invalid_range'),{total:row.bytes});
    demand(hex.test(row.backing),503);
    demand(reads<4,503); reads++;
    let bytes;
    try {
      const fd=await open(join(completedRoot,row.backing),flags);
      try {
        signal?.throwIfAborted();
        const st=await fd.stat();
        demand(st.isFile() && st.size===row.bytes,503);
        bytes=Buffer.alloc(length);
        for (let n=0;n<length;) {
          signal?.throwIfAborted();
          const {bytesRead}=await fd.read(bytes,n,length-n,offset+n);
          demand(bytesRead>0,503); n+=bytesRead;
        }
      } finally { await fd.close(); }
    } catch (e) {
      signal?.throwIfAborted();
      select(representationId,revision);
      throw error(503,'rec_unavailable');
    } finally { reads--; }
    signal?.throwIfAborted();
    select(representationId,revision);
    return {rep:representation(row),offset,bytes};
  }
  // Bind a destructive request to the exact representation revisions shown,
  // not to a count or byte total that a replacement could also satisfy.
  function storage(basis) {
    const rows=db.prepare('SELECT id,revision,bytes FROM media_rep ORDER BY id').all();
    const current=createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    if (basis===undefined) return {bytes:rows.reduce((sum,r)=>sum+r.bytes,0),basis:current};
    demand(current===basis && !reads,409);
    atomic(()=>{ for (const {id,revision} of rows) remove({representationId:id,revision}); });
    return storage();
  }
  return { recover, publish, remove, read, storage,
    find:videoId=>representation(byVideo.get(videoId)), stat:id=>representation(byId.get(id)),
    async usage() {
      const [completedBytes,incompleteBytes]=await Promise.all([diskBytes(completedRoot,false),diskBytes(workRoot,true)]);
      return {completedBytes,incompleteBytes};
    },
  };
}
// @relation(RF-SW-MEDIA-REC-016, RF-SW-MEDIA-REC-017, RF-SW-MEDIA-REC-018, RF-SW-MEDIA-REC-019, scope=range_end)
