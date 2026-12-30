import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { createPodcastAudio } from '../source/podcast-audio.mjs';

const id='a'.repeat(64), ref='b'.repeat(64), session='playback_1';
const args={id,ref,offset:0,length:196608,version:''};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function wav(value=0,size=124) {
  const data=Buffer.alloc(size,value); // Synthetic 8-bit mono PCM; no publisher media.
  data.write('RIFF',0); data.writeUInt32LE(data.length-8,4); data.write('WAVEfmt ',8);
  data.writeUInt32LE(16,16); data.writeUInt16LE(1,20); data.writeUInt16LE(1,22);
  data.writeUInt32LE(8000,24); data.writeUInt32LE(8000,28);
  data.writeUInt16LE(1,32); data.writeUInt16LE(8,34);
  data.write('data',36); data.writeUInt32LE(data.length-44,40);
  return data;
}
const response=(bytes,headers={})=>({status:200,headers:{'content-type':'audio/wav',
  'content-length':String(bytes.length),etag:'"edition-1"',...headers},body:[bytes]});
const pending={id,ref,pending:true};
async function until(fn) {
  for (let i=0;i<400;i++) {
    const value=await fn();
    if (value) return value;
    await pause(5);
  }
  assert.fail('Audio operation did not settle');
}
async function fixture(t,get,options={},record={}) {
  const root=await mkdtemp(join(tmpdir(),'rec-podcast-audio-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const entries=new Map([[id,{id,ref,url:'https://audio.example/ep',mime:'audio/wav',bytes:124,
    eligible:true,active:true,expiresAt:0,generation:0,...record}]]);
  const db={podcasts:{suppress:record=>{ entries.get(record.id).suppressed=true; }},podcastAudio:id=>entries.get(id),*podcastCandidates(){
    for(const item of entries.values()) if(item.eligible) yield item;
  }};
  let time=1000;
  const open=()=>createPodcastAudio(db,{root,get,now:()=>time,resolve:async()=>[{address:'1.1.1.1',family:4}],
    statfs:async()=>({bavail:1000000,bsize:4096}),...options});
  const audio=open();
  t.after(()=>audio.close());
  return {root,entries,audio,open,item:entries.get(id),advance:ms=>{time+=ms;},
    ready:(method='rec.audio',p=args,api=audio)=>until(async()=>{
      const result=await api.request(method,p);
      return result.pending ? null : result;
    })};
}

// @relation(RF-SWT-REC-POD-002, scope=range_start, role=Test)
test('purge checks the confirmed set, skips playback pins and prevents automatic refill',async t=>{
  let gets=0;
  const {audio,ready,root}=await fixture(t,()=>{gets++;return response(wav());});
  const empty=await audio.storage();
  await audio.step(); await ready();
  await assert.rejects(audio.storage(empty.basis),{status:409});
  const saved=await audio.storage(); assert.equal(saved.bytes,wav().length);
  await ready('rec.play',{...args,session});
  await assert.rejects(audio.storage(saved.basis),{status:409});
  await audio.request('rec.play',{id,ref,session,release:true});
  assert.equal((await audio.storage(saved.basis)).bytes,0);
  await audio.step();assert.equal(gets,1);assert.deepEqual(await readdir(root),[]);
  await ready('rec.play',{...args,session});assert.equal(gets,2);
});

test('only step starts automatic work, and serves exact validated versioned chunks',async t=>{
  const bytes=wav(); let calls=0;
  const {audio,ready,root}=await fixture(t,()=>{calls++;return response(bytes);});
  assert.deepEqual(await audio.request('rec.audio',args),pending);
  assert.equal(calls,0);
  await audio.step();
  const first=await ready('rec.audio',{...args,length:17});
  assert.deepEqual(first,{id,ref,offset:0,total:bytes.length,version:hash(bytes),mime:'audio/wav',
    data:bytes.subarray(0,17).toString('base64')});
  const tail=await audio.request('rec.audio',{...args,offset:17,version:first.version});
  assert.deepEqual(Buffer.from(tail.data,'base64'),bytes.subarray(17));
  await assert.rejects(audio.request('rec.audio',{...args,offset:1}),{status:416});
  await assert.rejects(audio.request('rec.audio',{...args,offset:bytes.length,version:first.version}),{status:416});
  await assert.rejects(audio.request('rec.audio',{...args,version:'f'.repeat(64)}),{status:409});
  await assert.rejects(audio.request('rec.audio',{...args,ref:'f'.repeat(64)}),{status:409});
  await assert.rejects(audio.request('rec.play',{...args,session,url:'https://other.example'}),{status:404});
  const names=await readdir(root);
  assert.equal(names.length,1);
  assert.equal((await stat(join(root,names[0]))).mode & 0o777,0o600);
  assert.equal(calls,1);
});

test('committed expiry applies across restarts; playback pins until release or idle TTL',async t=>{
  let calls=0;
  const f=await fixture(t,()=>{calls++;return response(wav());},{sessionTtlMs:2000});
  const {audio,root,item,advance}=f;
  await audio.step(); await f.ready();
  item.eligible=false; item.expiresAt=1000+86400000;
  await audio.close();
  const restarted=f.open(); t.after(()=>restarted.close());
  advance(86400000-1);
  assert.equal((await f.ready('rec.audio',args,restarted)).version,hash(wav()));
  await restarted.request('rec.play',{...args,session});
  advance(1); await restarted.step();
  await assert.rejects(restarted.request('rec.audio',args),{status:404});
  assert.equal((await readdir(root)).length,1);
  assert.deepEqual(await restarted.request('rec.play',{id,ref,session,release:true}),{id,ref,session,released:true});
  assert.deepEqual(await readdir(root),[]);
  await restarted.step(); assert.equal(calls,1);
  await restarted.request('rec.play',{...args,session});
  await f.ready('rec.play',{...args,session},restarted);
  advance(2000); await restarted.step();
  assert.deepEqual(await readdir(root),[]);
  item.eligible=true; item.expiresAt=0;
  await restarted.step(); await f.ready('rec.audio',args,restarted);
  assert.equal(calls,3);
});

test('read reversal cancels expiry, unsubscribe removes copies, and concurrent historical sessions coalesce',async t=>{
  let calls=0, deliver;
  const publisher=new Promise(r=>{deliver=r;});
  const {audio,ready,item,root,advance}=await fixture(t,()=>{calls++;return calls===1?response(wav()):publisher;});
  await audio.step(); await ready();
  item.eligible=false; item.expiresAt=1500;
  item.eligible=true; item.expiresAt=0; advance(500); await audio.step();
  await ready(); assert.equal(calls,1);
  item.active=item.eligible=false;
  await audio.step(); assert.deepEqual(await readdir(root),[]);
  await assert.rejects(audio.request('rec.audio',args),{status:404});
  const p={...args,session}, q={...args,session:'playback_2'};
  assert.deepEqual(await Promise.all([audio.request('rec.play',p),audio.request('rec.play',q)]),[pending,pending]);
  await until(()=>calls===2); deliver(response(wav()));
  await ready('rec.play',p);
  await audio.request('rec.play',{id,ref,session,release:true});
  assert.equal((await ready('rec.play',q)).total,124);
  await audio.request('rec.play',{id,ref,session:q.session,release:true});
  assert.deepEqual(await readdir(root),[]);
  assert.equal(calls,2);
});

test('late automatic transfers cannot publish after a read or corrected reference',async t=>{
  for (const change of ['read','corrected']) await t.test(change,async t=>{
    let deliver, entered=false;
    const publisher=new Promise(r=>{deliver=r;});
    const bytes=wav();
    const {audio,item,root}=await fixture(t,()=>({...response(bytes),body:(async function*(){
      yield bytes.subarray(0,55);
      entered=true;
      yield await publisher;
    })()}));
    await audio.step(); await until(()=>entered);
    assert.equal((await readdir(root)).length,1);
    item.eligible=false; item.expiresAt=100000;
    if(change==='corrected') item.ref='c'.repeat(64);
    deliver(bytes.subarray(55));
    await until(async()=>(await readdir(root)).length===0);
    await assert.rejects(audio.request('rec.audio',args),{status:change==='read'?404:409});
  });
});

test('resume a truncated transfer only for the matching strong validator; changed replies restart fresh',async t=>{
  for (const changed of [false,true]) await t.test(changed?'changed validator':'matching validator',async t=>{
    const original=wav(), replacement=wav(19), part=55;
    const {audio,ready,advance}=await fixture(t,(_url,h)=>{
      headers.push(h);
      if(headers.length===1) return {...response(original),body:[original.subarray(0,part)]};
      if(headers.length===2) return {status:206,headers:{'content-type':'audio/wav',
        'content-range':`bytes ${part}-${original.length-1}/${original.length}`,
        etag:changed?'"edition-2"':'"edition-1"'},body:[(changed?replacement:original).subarray(part)]};
      return response(replacement);
    });
    const headers=[];
    const failed=()=>until(async()=>{
      try { await audio.request('rec.audio',args); } catch(e) { assert.equal(e.status,503); return true; }
    });
    await audio.step(); await failed(); advance(1000); await audio.step();
    if(changed) { await failed(); advance(2000); await audio.step(); }
    const result=await ready();
    assert.equal(headers[1].Range,`bytes=${part}-`);
    assert.equal(headers[1]['If-Range'],'"edition-1"');
    if(changed) assert.equal(headers[2].Range,undefined);
    assert.equal(result.version,hash(changed?replacement:original));
    assert.deepEqual(Buffer.from(result.data,'base64'),changed?replacement:original);
  });
});

test('reject wrong media, oversized responses and private redirect destinations independently',async t=>{
  const cases=[
    ()=>response(Buffer.from('<html>not audio</html>')),
    ()=>response(wav(),{'content-type':'text/html'}),
    ()=>response(wav(),{'content-length':'536870913'}),
    ()=>response(wav(),{'content-encoding':'gzip'}),
    ()=>({status:302,headers:{location:'http://[::ffff:127.0.0.1]/'}}),
  ];
  for (const [index,result] of cases.entries()) await t.test(String(index),async t=>{
    let calls=0;
    const {audio,root}=await fixture(t,()=>{calls++;return result();});
    await audio.step();
    await until(async()=>{
      try { await audio.request('rec.audio',args); } catch(e) { assert.equal(e.status,404); return true; }
    });
    assert.equal(calls,1);
    assert.deepEqual(await readdir(root),[]);
  });
});

test('reports storage pressure without publisher traffic, then honors Retry-After',async t=>{
  let space=0, calls=0;
  const {audio,ready,advance}=await fixture(t,()=>++calls===1?{status:429,headers:{'retry-after':'8'}}:response(wav()),
    {statfs:async()=>({bavail:space,bsize:4096})});
  const failed=()=>until(async()=>{
    try { await audio.request('rec.audio',args); } catch(e) { assert.equal(e.status,503); return true; }
  });
  await audio.step(); await failed(); assert.equal(calls,0);
  space=1000000; advance(1000); await audio.step(); await failed(); assert.equal(calls,1);
  advance(7999); await audio.step(); assert.equal(calls,1);
  advance(1); await audio.step(); await ready(); assert.equal(calls,2);
});
test('startup reconciles missed expiry and prunes orphaned partials before serving',async t=>{
  let calls=0;
  const f=await fixture(t,()=>{calls++;return response(wav());});
  await f.audio.step(); await f.ready(); await f.audio.close();
  await writeFile(join(f.root,`${id}.${ref}.part`),wav().subarray(0,55),{mode:0o600});
  f.item.eligible=false; f.item.expiresAt=1001; f.advance(1);
  const restarted=f.open(); t.after(()=>restarted.close());
  await assert.rejects(restarted.request('rec.audio',args),{status:404});
  await restarted.step();
  assert.deepEqual(await readdir(f.root),[]);
  assert.equal(calls,1);
});

test('recovery discards a pre-removal copy even if the re-added episode is now eligible',async t=>{
  let calls=0;
  const f=await fixture(t,()=>{calls++;return response(wav());});
  await f.audio.step(); await f.ready(); await f.audio.close();
  assert.equal((await readdir(f.root)).length,1);
  f.item.generation=1; // Removal and re-add committed before the audio lane could sweep.
  const restarted=f.open(); t.after(()=>restarted.close());
  assert.deepEqual(await restarted.request('rec.audio',args),pending);
  assert.deepEqual(await readdir(f.root),[]);
  await restarted.step(); await f.ready('rec.audio',args,restarted);
  await restarted.close();
  const again=f.open(); t.after(()=>again.close());
  assert.equal((await again.request('rec.audio',args)).version,hash(wav()));
  assert.equal(calls,2);
});

test('retired representation stays pinned but cannot be served, and stale release works',async t=>{
  const {audio,ready,item,root}=await fixture(t,()=>response(wav()));
  await audio.step(); await ready('rec.play',{...args,session});
  item.ref='c'.repeat(64); item.eligible=false;
  await audio.step();
  await assert.rejects(audio.request('rec.play',{...args,session}),{status:409});
  assert.equal((await readdir(root)).length,1);
  await audio.request('rec.play',{id,ref,session,release:true});
  assert.deepEqual(await readdir(root),[]);
});

test('redirect target replacement neither forwards a range to the new URL nor mixes bytes',async t=>{
  const requests=[], first=wav(), second=wav(12);
  let moved=false;
  const {audio,ready,advance}=await fixture(t,(url,headers)=>{
    requests.push([url.href,headers.Range]);
    if (url.hostname==='audio.example') return {status:302,headers:{location:
      moved?'https://new.example/audio':'https://cdn.example/audio'}};
    if (url.hostname==='cdn.example') return {...response(first),body:[first.subarray(0,55)]};
    return response(second);
  });
  await audio.step();
  await until(async()=>{
    try { await audio.request('rec.audio',args); } catch(e) { assert.equal(e.status,503); return true; }
  });
  moved=true; advance(1000); await audio.step();
  assert.equal((await ready()).version,hash(second));
  assert.deepEqual(requests,[['https://audio.example/ep',undefined],['https://cdn.example/audio',undefined],
    ['https://audio.example/ep',undefined],['https://new.example/audio',undefined]]);
});

test('a stalled publisher uses at most four timed attempts and never blocks other eligible work',async t=>{
  const other='d'.repeat(64), delivery=new AbortController();
  let calls=0;
  const {audio,ready,entries,item,advance,root}=await fixture(t,url=>{
    if (url.pathname==='/independent') return response(wav());
    calls++; return new Promise(()=>{});
  },{attemptMs:50});
  entries.set(other,{...item,id:other,url:'https://audio.example/independent'});
  await audio.step();
  await ready('rec.audio',{...args,id:other});
  delivery.abort();
  await assert.rejects(audio.request('rec.play',{...args,session},delivery.signal),{status:503});
  for (const delay of [1000,2000,4000,86400000]) {
    await until(async()=>{
      try { await audio.request('rec.audio',args); } catch(e) { assert.equal(e.status,503); return true; }
    });
    advance(delay); await audio.step();
  }
  assert.equal(calls,4);
  assert.equal((await readdir(root)).length,1);
});

test('serves a full 192 KiB chunk and a short tail without carrying extra bytes',async t=>{
  const bytes=wav(11,200000);
  const {audio,ready}=await fixture(t,()=>response(bytes));
  await audio.step();
  const first=await ready();
  assert.equal(first.total,bytes.length);
  assert.deepEqual(Buffer.from(first.data,'base64'),bytes.subarray(0,196608));
  const tail=await audio.request('rec.audio',{...args,offset:196608,version:first.version});
  assert.deepEqual(Buffer.from(tail.data,'base64'),bytes.subarray(196608));
  await assert.rejects(audio.request('rec.audio',{...args,length:196609}),{status:416});
});

test('validates a complete MPEG stream and rejects a mid-frame cut even with a matching HTTP length',async t=>{
  const frame=Buffer.alloc(417);
  Buffer.from([0xff,0xfb,0x90,0]).copy(frame); // MPEG1 Layer III, 128 kbps, 44.1 kHz.
  const original=Buffer.concat([frame,frame]);
  let bytes=original;
  const {audio,ready,item}=await fixture(t,()=>response(bytes,{'content-type':'audio/mpeg'}),{}, {mime:'audio/mp3'});
  await audio.step();
  const result=await ready();
  assert.equal(result.mime,'audio/mpeg');
  assert.equal(result.version,hash(original));
  bytes=original.subarray(0,-1); item.ref='c'.repeat(64);
  await audio.step();
  await until(async()=>{
    try { await audio.request('rec.audio',{...args,ref:item.ref}); }
    catch(e) { assert.equal(e.status,404); return true; }
  });
});

// Minimal audio-only Matroska/WebM structure with a synthetic Opus block.
const element=(id,body)=>Buffer.concat([Buffer.from(id,'hex'),Buffer.from([0x80|body.length]),body]);
function webm(type=2) {
  const track=element('ae',Buffer.concat([element('d7',Buffer.of(1)),element('83',Buffer.of(type)),
    element('86',Buffer.from('A_OPUS'))]));
  return Buffer.concat([element('1a45dfa3',element('4282',Buffer.from('webm'))),
    element('18538067',Buffer.concat([element('1654ae6b',track),
      element('1f43b675',element('a3',Buffer.from([0x81,0,0,0x80,0xf8,0xff,0xfe]))) ]))]);
}
test('validates WebM audio enclosures without accepting a video track',async t=>{
  let bytes=webm();
  const {audio,ready,item}=await fixture(t,()=>response(bytes,{'content-type':'audio/webm'}),{}, {mime:'audio/webm'});
  await audio.step(); assert.equal((await ready()).version,hash(bytes));
  bytes=webm(1); item.ref='c'.repeat(64);
  await audio.step();
  await until(async()=>{
    try { await audio.request('rec.audio',{...args,ref:item.ref}); }
    catch(e) { assert.equal(e.status,404); return true; }
  });
});
// @relation(RF-SWT-REC-POD-002, scope=range_end)
