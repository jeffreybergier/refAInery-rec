// Optional integration: run with the sibling NOC podcast routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assembled } from './assembled.mjs';

// @relation(RF-SWT-HELM-POD-001, RF-SWT-REC-POD-001, scope=line, role=Test)
test('local and protected podcast clients share ordered state and recover the original receipt',{timeout:15000},async t=>{
  const {id,newsAudioId,local,remote,pat,close}=await assembled(undefined,{podcastFixture:true});
  t.after(close);
  async function call(base,path,body,status=200) {
    const headers={Origin:base};
    if (base===remote) headers.Authorization=`Bearer ${pat}`;
    if (body) Object.assign(headers,{'Content-Type':'application/json','X-RefAInery-Request':path==='play'?'rec-play':'rec-podcast'});
    const reply=await fetch(`${base}/api/rec/${path}`,{headers,method:body?'POST':'GET',body:JSON.stringify(body)});
    assert.equal(reply.status,status,path);
    if (status===200) return reply.json();
  }
  const sync=await call(local,'sync'), config=sync.rows.find(row=>row.type==='config');
  assert.equal(config.queueVersion,0); assert.equal(config.podcastStatus,'configured');
  const episode=sync.rows.find(row=>row.id===id);
  assert.equal(episode.audioMime,'audio/mpeg'); assert.equal(episode.eligible,false);
  assert.doesNotMatch(JSON.stringify(episode),/episode\.mp3/);
  const enqueue={id,operationId:randomUUID(),action:'enqueue',queueVersion:config.queueVersion};
  const added=await call(remote,'podcast',enqueue);
  assert.equal(added.queueVersion,1);
  await call(local,'podcast',{...enqueue,operationId:randomUUID(),action:'remove'},409);
  await call(local,'podcast',{id,operationId:randomUUID(),action:'checkpoint',positionMs:100000,durationMs:600000});
  assert.equal((await call(remote,`item?id=${id}`)).positionMs,100000);
  const complete={id,operationId:randomUUID(),action:'complete'};
  const finished=await call(local,'podcast',complete);
  assert.equal(finished.queueVersion,2);
  const lookup=`receipt?operationId=${complete.operationId}`;
  assert.deepEqual(await call(remote,lookup),finished);
  assert.deepEqual(await call(remote,'podcast',complete),finished);
  const {rows}=await call(remote,`sync?cursor=${added.cursor}`);
  assert.deepEqual(rows.filter(r=>r.id===id).map(r=>[r.positionMs,r.queueIndex]),[[100000,1],[0,0]]);
  assert.equal(rows.findLast(r=>r.id===id).expiresAt,0,'replaying a read episode does not renew retention');
  const {audioRef:ref}=episode;
  await call(remote,`audio?id=${id}&ref=${ref}&offset=0&length=1&version=`,undefined,404);
  const session='fixture-session';
  assert.deepEqual(await call(remote,'play',{id,ref,session,release:true}),{id,ref,session,released:true});

  const news=sync.rows.find(row=>row.id===newsAudioId);
  assert.equal(news.audioMime,'audio/wav'); assert.equal(news.read,false);
  assert.equal(sync.rows.find(row=>row.id===news.source).podcastKnown,false);
  for (const base of [local,remote]) {
    await call(base,`audio?id=${news.id}&ref=${news.audioRef}&offset=0&length=1&version=`,undefined,404);
    await call(base,'play',{id:news.id,ref:news.audioRef,session,offset:0,length:1,version:''},404);
  }
  const deniedOp=randomUUID();
  await call(remote,'podcast',{id:news.id,operationId:deniedOp,action:'checkpoint',positionMs:100},404);
  await call(local,`receipt?operationId=${deniedOp}`,undefined,404);
});
