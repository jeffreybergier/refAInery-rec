import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { link, mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Library } from '../source/library.mjs';
import { createMediaLibrary, migrate } from '../source/media-library.mjs';

const videoId='1'.repeat(64);
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'rec-library-'));
  const completedRoot=join(root,'completed'), workRoot=join(root,'work');
  const job=join(workRoot,'a'.repeat(64));
  await mkdir(completedRoot); await mkdir(job,{recursive:true});
  const file=join(job,'result.mp4'), db=new Library(':memory:');
  t.after(async()=>{db.close(); await rm(root,{force:true,recursive:true});});
  const ctx=db.mediaContext(()=>123);
  db.migrateMedia('library',migrate);
  const library=createMediaLibrary(ctx,{completedRoot,workRoot});
  const publish=commitJob=>library.publish({videoId,file,durationMs:600000,commitJob});
  return {ctx,library,publish,file,completedRoot,workRoot};
}

test('storage purge is limited to the confirmed set of completed videos',async t=>{
  const {library,publish,file}=await fixture(t);
  const empty=library.storage();
  await writeFile(file,'data'); const rep=await publish(()=>{});
  const saved=library.storage(); assert.equal(saved.bytes,4);
  assert.throws(()=>library.storage(empty.basis),{status:409});
  assert.ok(library.stat(rep.id));
  assert.equal(library.storage(saved.basis).bytes,0);
  assert.equal(library.stat(rep.id),null);
});

// @relation(RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('rolled-back publication is invisible; recovery removes orphan files and detects corrupt backing bytes',async t=>{
  const {library,publish,file,completedRoot}=await fixture(t);
  await writeFile(file,'abcd');
  await assert.rejects(publish(()=>{throw Error('stale job');}),/stale job/);
  assert.equal(library.find(videoId),null);
  await writeFile(file,'abcd');
  const rep=await publish(()=>{});
  const [name]=await readdir(completedRoot);
  await writeFile(join(completedRoot,'2'.repeat(64)),'orphan');
  await library.recover();
  assert.deepEqual(await readdir(completedRoot),[name]);
  assert.deepEqual(library.stat(rep.id),rep);
  await writeFile(join(completedRoot,name),'dcba');
  await library.recover();
  assert.equal(library.stat(rep.id),null);
});

// @relation(RF-SWT-MEDIA-REC-018, RF-SWT-MEDIA-REC-019, scope=line, role=Test)
test('exact bounded pulls, rollback-safe removal, and equal-sized replacement with a fresh revision',async t=>{
  const {ctx,library,publish,file}=await fixture(t);
  await writeFile(file,'abcd');
  const first=await publish(rep=>assert.equal(rep.bytes,4));
  const {id:representationId,revision}=first;
  const read=(offset,length)=>library.read({representationId,revision,offset,length});
  assert.equal((await read(1,3)).bytes.toString(),'bcd');
  const inFlight=Array.from({length:4},()=>read(0,4));
  await assert.rejects(read(0,4),{status:503});
  for (const result of await Promise.all(inFlight)) assert.equal(result.bytes.toString(),'abcd');
  for(const [offset,length] of [[-1,1],[0,0],[4,1],[1,4],[0,65537]])
    await assert.rejects(read(offset,length),{status:416});
  assert.throws(()=>ctx.atomic(()=>library.remove({representationId,revision:'3'.repeat(64)})),{status:409});
  assert.throws(()=>ctx.atomic(()=>{library.remove({representationId,revision}); throw Error('rollback');}),/rollback/);
  assert.equal((await read(0,4)).bytes.toString(),'abcd');
  assert.deepEqual(await library.usage(),{completedBytes:4,incompleteBytes:0});
  const pending=read(0,4);
  ctx.atomic(()=>library.remove({representationId,revision}));
  await assert.rejects(pending,{status:404});
  await library.recover();
  await writeFile(file,'wxyz');
  assert.deepEqual(await library.usage(),{completedBytes:0,incompleteBytes:4});
  const second=await publish(()=>{});
  assert.equal(second.id,representationId);
  assert.notEqual(second.revision,revision);
  await assert.rejects(read(0,1),{status:409});
  const signal=AbortSignal.abort();
  await assert.rejects(library.read({representationId,revision:second.revision,offset:0,length:1,signal}),{name:'AbortError'});
});

// @relation(RF-SWT-MEDIA-REC-016, RF-SWT-MEDIA-REC-019, scope=line, role=Test)
test('process death at promotion/commit and removal/unlink boundaries recovers without exposing orphan bytes',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rec-crash-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const completedRoot=join(root,'completed'), workRoot=join(root,'work'), dbFile=join(root,'db');
  const job=join(workRoot,'a'.repeat(64)), file=join(job,'result.mp4');
  await mkdir(completedRoot); await mkdir(job,{recursive:true});
  const child=body=>spawnSync(process.execPath,['--input-type=module','-e',`
    import { Library } from ${JSON.stringify(new URL('../source/library.mjs',import.meta.url).href)};
    import { createMediaLibrary,migrate } from ${JSON.stringify(new URL('../source/media-library.mjs',import.meta.url).href)};
    const db=new Library(${JSON.stringify(dbFile)}), ctx=db.mediaContext();
    db.migrateMedia('library',migrate);
    const library=createMediaLibrary(ctx,${JSON.stringify({completedRoot,workRoot})});
    const videoId=${JSON.stringify(videoId)}, file=${JSON.stringify(file)};
    ${body}
  `],{timeout:3000,env:{}});
  await writeFile(file,'abcd');
  assert.equal(child(`await library.publish({videoId,file,durationMs:1,commitJob(){process.exit(73);}});`).status,73);
  assert.equal((await readdir(completedRoot)).length,1);
  const db=new Library(dbFile); t.after(()=>db.close());
  const ctx=db.mediaContext();
  const library=createMediaLibrary(ctx,{completedRoot,workRoot});
  assert.equal(library.find(videoId),null);
  await library.recover();
  assert.deepEqual(await readdir(completedRoot),[]);
  await writeFile(file,'abcd');
  await library.publish({videoId,file,durationMs:1,commitJob(){}});
  assert.equal(child(`const {id:representationId,revision}=library.find(videoId);
    ctx.atomic(()=>library.remove({representationId,revision})); process.exit(74);`).status,74);
  assert.equal(library.find(videoId),null);
  assert.equal((await readdir(completedRoot)).length,1);
  await library.recover();
  assert.deepEqual(await readdir(completedRoot),[]);
});

// @relation(RF-SWT-MEDIA-REC-016, scope=line, role=Test)
test('publication refuses staged symlinks and external hard links',async t=>{
  const {publish,file,completedRoot}=await fixture(t);
  const outside=join(completedRoot,'sentinel');
  await writeFile(outside,'abcd'); await symlink(outside,file);
  await assert.rejects(publish(()=>assert.fail('must not publish')));
  await unlink(file);
  await link(outside,file);
  await assert.rejects(publish(()=>{}),{status:400});
  assert.deepEqual(await readdir(completedRoot),['sentinel']);
});
