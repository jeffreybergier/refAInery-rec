import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Library } from '../source/library.mjs';
import { feed, subscriptions } from '../source/feeds.mjs';
import { collect } from '../source/collector.mjs';
import { createPodcastAudio } from '../source/podcast-audio.mjs';

const url='https://publisher.invalid/feed', empty='<opml><body/></opml>';
const opml=(label='News',folder='日本')=>`<opml><body><outline text="${folder}"><outline text="Inner"><outline text="${label}" xmlUrl="${url}"/><outline xmlUrl="${url}#duplicate"/></outline></outline></body></opml>`;
const [source]=subscriptions(opml());
const xml=(...ids)=>`<rss><channel>${ids.map(id=>`<item><guid>${id}</guid><title>${id}</title><pubDate>Thu, 1 Jan 1970 00:00:15 GMT</pubDate><enclosure url="/${id}.mp3?private=fixture" type="audio/mpeg" length="1234"/><description>notes</description></item>`).join('')}</channel></rss>`;
const episodes=(...ids)=>feed(xml(...ids),url);
const day=86400000;
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'rec-pod-')), file=join(dir,'library.sqlite');
  let now=1000, db=new Library(file,()=>now);
  t.after(()=>{ db.close(); rmSync(dir,{recursive:true}); });
  return { get db(){return db;}, file, clock(value){now=value;}, reopen(){db.close(); return db=new Library(file,()=>now);},
    poll(...ids){ db.receive(db.due(Number.MAX_SAFE_INTEGER)[0],episodes(...ids),{etag:'"good"'},now); } };
}
test('collection marks share one flag, preserve progress and fence the displayed revision',t=>{
  const fx=fixture(t), {db}=fx;
  db.configure(opml(),'podcast'); fx.poll(); fx.poll('one','two');
  const [id,other]=ids('one','two');
  db.podcast({id,operationId:'progress-1',action:'checkpoint',positionMs:120000,durationMs:600000});
  const mark=(scope,read,operationId)=>({scope,read,operationId,cursor:db.cursor()});
  const partial=mark('podcast-progress',true,'progress-2');
  const stale=mark('podcast-all',true,'progress-3');
  assert.deepEqual(db.read(partial),db.read(partial));
  assert.ok(db.item(id).read && !db.item(other).read);
  assert.throws(()=>db.read(stale),{status:409});
  db.read(mark('podcast-all',true,'progress-4'));
  assert.ok(db.item(other).read);
  db.read(mark(source.id,false,'progress-5'));
  assert.ok(!db.item(id).read && !db.item(other).read);
  assert.equal(db.item(id).positionMs,120000);
  assert.throws(()=>db.read(mark('news-all',true,'progress-6')),{status:404});
});
const config=db=>db.get('config');
const state=db=>db.get(source.id);
const row=(db,name)=>db.item(episodes(name)[0].id);
const ids=(...names)=>episodes(...names).map(item=>item.id);

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('episode bookmarks follow the video thresholds, independent of listening history',t=>{
  const fx=fixture(t); let {db}=fx;
  db.configure(opml(),'podcast'); fx.poll();
  const [episode]=episodes('policy'), {id}=episode;
  let serial=0;
  const receive=durationMs=>db.receive(source,[{...episode,durationMs}],{},2000);
  const checkpoint=(positionMs,extra={})=>db.podcast({id,operationId:`policy-${++serial}`,action:'checkpoint',positionMs,...extra});
  for (const [duration,position,expected] of [[479999,120000,0],[480000,120000,0],[480001,120000,120000],
    [600000,60000,0],[600000,60001,60001],[600000,539999,539999],[600000,540000,0]]) {
    receive(duration); checkpoint(position);
    const item=db.item(id);
    assert.equal(item.positionMs,expected); assert.ok(item.listenedAt); assert.ok(!item.read);
  }
  checkpoint(300000); receive(480000); assert.equal(db.item(id).positionMs,0);
  // Old clients may already have synchronized a now-ineligible position.
  db.db.exec(`UPDATE changes SET data=json_set(data,'$.positionMs',120000) WHERE seq=(SELECT seq FROM current WHERE id='${id}'); PRAGMA user_version=1`);
  const before=db.cursor(); db=fx.reopen();
  assert.equal(db.item(id).positionMs,0); assert.notEqual(db.cursor(),before);
  const clean=db.cursor(); db=fx.reopen(); assert.equal(db.cursor(),clean);
  const [unknown]=episodes('unknown'); db.receive(source,[unknown],{},3000);
  const play={id:unknown.id,action:'checkpoint',operationId:'measured',positionMs:100000,durationMs:600000};
  const ack=db.podcast(play); assert.deepEqual(db.podcast(play),ack);
  assert.equal(db.item(unknown.id).positionMs,100000);
  assert.equal(db.item(unknown.id).durationMs,600000);
  assert.throws(()=>db.podcast({...play,operationId:'bad-duration',durationMs:-1}),{status:400});
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('independent last-good settings and names, deduplicated placements, same canonical history',t=>{
  const fx=fixture(t); let {db}=fx;
  assert.deepEqual(config(db),{type:'config',id:'config',status:'setup',newsStatus:'setup',podcastStatus:'setup',queueVersion:0});
  db.configure(opml()); db.configure(opml('Show'),'podcast');
  assert.equal(db.due(1000).length,1);
  assert.equal(state(db).title,'News'); assert.equal(state(db).podcastTitle,'Show');
  assert.equal(state(db).folders.length,2); assert.equal(state(db).podcastFolders.length,2);
  assert.notEqual(state(db).folders[0].id,state(db).podcastFolders[0].id);
  assert.equal(state(db).podcastFolders[1].parent,state(db).podcastFolders[0].id);
  fx.poll('first');
  const podcasts=state(db).podcastFolders;
  assert.equal(db.configure('<opml><body>','podcast'),false);
  db=fx.reopen(); db.configure(undefined,'podcast');
  assert.equal(config(db).newsStatus,'configured'); assert.equal(config(db).podcastStatus,'invalid');
  assert.equal(config(db).status,'invalid');
  assert.deepEqual(state(db).podcastFolders,podcasts);
  db.configure(opml('Renamed','Moved'),'news');
  assert.equal(db.due(1000).length,0,'renames must not schedule initialization');
  db.configure(empty,'news');
  assert.equal(state(db).newsActive,false); assert.equal(state(db).newsKnown,true);
  assert.equal(state(db).active,true); assert.equal(state(db).podcastActive,true);
  db.configure(empty,'podcast');
  assert.equal(state(db).active,false); assert.equal(state(db).podcastKnown,true);
  assert.equal(state(db).podcastTitle,'Show');
  assert.equal(db.due(Number.MAX_SAFE_INTEGER).length,0);
  assert.equal(row(db,'first').read,true);
  assert.equal(db.bodies([row(db,'first').ref]).bodies[0].body,'notes');
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
for (const [first,second] of [['news','podcast'],['podcast','news']]) {
  test(`initialization survives failure and restart; ${second} addition uses a 304 when ${first} was first`,async t=>{
    const fx=fixture(t); let {db}=fx;
    db.configure(opml(),first);
    await collect(db,1000,async()=>{throw Error('simulated outage');});
    assert.equal(state(db).failed,true);
    db=fx.reopen();
    assert.equal(db.due(60999).length,0);
    fx.clock(61000);
    const success=async target=>({status:200,url:target,headers:{etag:'"good"'},bytes:Buffer.from(xml('archive'))});
    await collect(db,61000,success);
    assert.equal(row(db,'archive').read,true);
    assert.equal(row(db,'archive').expiresAt,0); assert.equal(row(db,'archive').listenedAt,0);
    assert.deepEqual([...db.podcastCandidates()],[]);
    const cursor=db.sync().cursor;
    fx.clock(961000);
    await collect(db,961000,async target=>({...await success(target),bytes:Buffer.from(xml('backdated'))}));
    assert.equal(row(db,'backdated').read,false);
    assert.ok(row(db,'backdated').published<row(db,'archive').received);
    db.configure(opml('Second'),second);
    const checks=[];
    await collect(db,961001,async (target,headers)=>{
      checks.push([target,headers]); return {status:304,url:target,headers:{}};
    });
    assert.deepEqual(checks,[[url,{'If-None-Match':'"good"'}]]);
    assert.equal(row(db,'backdated').read,true); assert.equal(row(db,'backdated').expiresAt,0);
    assert.equal(row(db,'backdated').completedAt,0);
    assert.deepEqual([...db.podcastCandidates()],[]);
    assert.equal(db.sync(cursor).rows.filter(r=>r.id===row(db,'backdated').id).at(-1).read,true);
    const [id]=ids('backdated');
    db.read({operationId:'explicit-unread',id,read:false});
    db.configure(opml('Moved','New Folder'),second); db.configure(opml('Added placement'),first);
    assert.equal(db.due(961002).length,0);
    db.receive(db.due(2000000)[0],null,{},2000000);
    assert.equal(row(db,'backdated').read,false,'same membership never reinitializes');
    assert.equal(row(db,'backdated').eligible,true);
  });
}

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('simultaneous additions coalesce, removal cancels pending, resubscription initializes again',t=>{
  const fx=fixture(t), {db}=fx;
  db.configure(opml()); db.configure(opml(),'podcast');
  const cursor=db.sync().cursor;
  fx.poll('old');
  const versions=db.sync(cursor).rows.filter(r=>r.type==='item');
  assert.equal(versions.length,1); assert.equal(versions[0].read,true); assert.equal(versions[0].eligible,false);
  fx.poll('new');
  db.configure(empty); db.configure(opml()); db.configure(empty);
  fx.poll('after-removal');
  assert.equal(row(db,'new').read,false); assert.equal(row(db,'after-removal').eligible,true);
  db.podcast({operationId:'real-listen',id:row(db,'new').id,action:'checkpoint',positionMs:123});
  db.configure(opml()); fx.poll();
  assert.equal(row(db,'new').read,true); assert.equal(row(db,'after-removal').read,true);
  assert.equal(row(db,'new').positionMs,0); assert.equal(row(db,'new').listenedAt,1000);
  assert.equal(row(db,'new').expiresAt,0);
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('acquisition crash before commit leaves items, initialization, validators and cursor atomic',t=>{
  const fx=fixture(t), {db}=fx;
  db.configure(opml(),'podcast');
  const cursor=db.sync().cursor;
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import { Library } from './source/library.mjs';
    const db=new Library(process.argv[1]);
    const put=db.put.bind(db);
    db.put=row=>{ put(row); if (row.type==='item') process.exit(77); };
    db.receive(db.due(1000)[0],JSON.parse(process.argv[2]),{etag:'"lost"'},1000);
  `,fx.file,JSON.stringify(episodes('old'))],{cwd:new URL('..',import.meta.url),timeout:3000});
  assert.equal(child.status,77,child.stderr.toString());
  assert.equal(fx.reopen().sync().cursor,cursor);
  assert.equal(fx.db.due(1000)[0].etag,null);
  fx.poll('old'); assert.equal(row(fx.db,'old').read,true);
  assert.deepEqual([...fx.db.podcastCandidates()],[]);
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('a paginated backlog publishes only baseline state; corrections revoke scoped media without losing notes or history',t=>{
  const fx=fixture(t), {db}=fx;
  db.configure(opml(),'podcast');
  const archive=Array.from({length:500},(_,i)=>`old-${i}`);
  const cursor=db.sync().cursor;
  fx.poll(...archive);
  let page=db.sync(cursor), count=0;
  while (true) {
    for (const item of page.rows.filter(r=>r.type==='item')) {
      assert.ok(item.read && !item.eligible && !item.expiresAt && !item.listenedAt);
      count++;
    }
    if (!page.more) break;
    page=db.sync(page.cursor);
  }
  assert.equal(count,500); assert.deepEqual([...db.podcastCandidates()],[]);
  const episode=(suffix,content='')=>feed(`<rss><channel><item><guid>new</guid><title>New</title>${content}
    <enclosure url="/file${suffix}.mp3" type="audio/mpeg"/><itunes:image href="/cover${suffix}.png"/>
    </item></channel></rss>`,url);
  db.receive(source,episode('-one','<description>Original show notes</description>'),{},2000);
  const [id]=ids('new'), first=db.item(id);
  assert.equal(db.image(id,first.artwork),'https://publisher.invalid/cover-one.png');
  assert.throws(()=>db.image(id,first.artwork,{id,asset:first.artwork,format:'doc-v1',ref:first.ref}),{status:404});
  assert.throws(()=>db.image(id,first.artwork,{id,asset:first.artwork,ref:'f'.repeat(64)}),{status:404});
  db.podcast({id,operationId:'listen-correction',action:'checkpoint',positionMs:123000,durationMs:600000});
  db.receive(source,episode('-two'),{},3000);
  const corrected=db.item(id);
  assert.equal(corrected.positionMs,123000); assert.equal(corrected.ref,first.ref); assert.equal(corrected.read,false);
  assert.notEqual(corrected.audioRef,first.audioRef);
  assert.equal(db.podcastAudio(id).url,'https://publisher.invalid/file-two.mp3');
  assert.throws(()=>db.image(id,first.artwork),{status:404});
  assert.equal(db.image(id,corrected.artwork),'https://publisher.invalid/cover-two.png');
  assert.doesNotMatch(JSON.stringify(corrected),/file-two|cover-two/);
  db.receive(source,feed('<feed><entry><id>new</id><title>No enclosure</title></entry></feed>',url),{},4000);
  assert.equal(db.item(id).audioRef,''); assert.equal(db.item(id).positionMs,123000);
  assert.equal(db.podcastAudio(id),null); assert.deepEqual([...db.podcastCandidates()],[]);
});

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('bulk News and podcast folders share transitions; repeated reads do not extend expiry',t=>{
  const fx=fixture(t); let {db}=fx;
  db.configure(opml()); db.configure(opml(),'podcast');
  fx.poll(); fx.poll('one','two');
  const [one,two]=ids('one','two');
  assert.deepEqual(new Set([...db.podcastCandidates()].map(r=>r.id)),new Set([one,two]));
  assert.partialDeepStrictEqual(db.podcastAudio(one),{id:one,ref:row(db,'one').audioRef,url:'https://publisher.invalid/one.mp3?private=fixture',
    mime:'audio/mpeg',bytes:1234,eligible:true,expiresAt:0,active:true});
  assert.doesNotMatch(JSON.stringify(db.sync()),/private=fixture/);
  const bulk=(operationId,scope)=>db.read({operationId,scope,cursor:db.sync().cursor,read:true});
  const ack=bulk('news-bulk',state(db).folders[0].id);
  assert.equal(row(db,'one').readAt,1000); assert.equal(row(db,'one').expiresAt,1000+day);
  assert.deepEqual([...db.podcastCandidates()],[]);
  fx.clock(1000+day-1); db=fx.reopen(); assert.equal(db.podcastAudio(one).expiresAt,1000+day);
  fx.clock(1000+day); assert.equal(db.podcastAudio(one).eligible,false);
  assert.deepEqual(db.receipt('news-bulk'),ack);
  db.read({operationId:'set-read-again',id:one,read:true});
  assert.equal(row(db,'one').expiresAt,1000+day); assert.equal(row(db,'one').listenedAt,0);
  db.read({operationId:'reverse-read',id:two,read:false});
  assert.equal(row(db,'two').expiresAt,0); assert.equal(row(db,'two').eligible,true);
  db.configure(empty); // Only the collection-qualified Podcasts folder remains.
  bulk('pod-bulk',state(db).podcastFolders[0].id);
  assert.equal(row(db,'two').expiresAt,1000+2*day);
  db.configure(opml()); db.configure(empty,'podcast');
  assert.equal(state(db).active,true); assert.equal(db.podcastAudio(two).active,false);
  assert.deepEqual([...db.podcastCandidates()],[]);
});

function wavFixture(fx) {
  const root=join(fx.file,'..','audio'); mkdirSync(root,{mode:0o700});
  const bytes=Buffer.alloc(124); // Silent test-only PCM.
  bytes.write('RIFF',0); bytes.writeUInt32LE(116,4); bytes.write('WAVEfmt ',8); bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20); bytes.writeUInt16LE(1,22); bytes.writeUInt32LE(8000,24); bytes.writeUInt32LE(8000,28);
  bytes.writeUInt16LE(1,32); bytes.writeUInt16LE(8,34); bytes.write('data',36); bytes.writeUInt32LE(80,40);
  const snapshot=names=>feed(xml(...names).replaceAll('audio/mpeg','audio/wav').replaceAll('1234','124'),url);
  return {root,bytes,snapshot,response:{status:200,headers:{'content-type':'audio/wav','content-length':'124'},body:[bytes]},
    transport:{statfs:async()=>({bavail:1000000,bsize:4096}),resolve:async()=>[{address:'1.1.1.1',family:4}]}};
}

async function playChunk(audio,method,params) {
  for (let i=0;i<200;i++) {
    const result=await audio.request(method,params);
    if (!result.pending) return result;
    await delay(5);
  }
  assert.fail('Audio operation did not settle');
}

// @relation(RF-SWT-REC-POD-001, RF-SWT-REC-POD-002, scope=line, role=Test)
test('playable News-only items cannot acquire audio; unsubscribed podcast history can replay',{timeout:5000},async t=>{
  const fx=fixture(t), {db}=fx, {root,bytes,snapshot,response,transport}=wavFixture(fx);
  let requests=0, lookups=0;
  const audio=createPodcastAudio(db,{root,...transport,resolve:(...args)=>{lookups++;return transport.resolve(...args);},
    get:()=>{requests++;return response;}});
  const [id]=ids('episode'), session='replay-fixture';
  try {
    db.configure(opml()); db.receive(source,snapshot([]),{},1000);
    db.receive(source,snapshot(['episode']),{},1001);
    const episode=db.item(id), ref=episode.audioRef, args={id,ref,offset:0,length:124,version:''};
    assert.ok(ref); assert.equal(episode.audioMime,'audio/wav'); assert.equal(episode.read,false);
    assert.equal(state(db).podcastKnown,false);
    await audio.step();
    await assert.rejects(audio.request('rec.audio',args),{status:404});
    await assert.rejects(audio.request('rec.play',{...args,session}),{status:404});
    assert.equal(db.podcastAudio(id),null);
    assert.deepEqual([...db.podcastCandidates()],[]);
    assert.equal(lookups,0); assert.equal(requests,0);
    assert.deepEqual(readdirSync(root),[]);
    assert.throws(()=>db.podcast({id,operationId:'denied-checkpoint',action:'checkpoint',positionMs:1}),{status:404});
    assert.throws(()=>db.receipt('denied-checkpoint'),{status:404});
    assert.deepEqual(db.item(id),episode);

    db.configure(opml(),'podcast'); db.receive(source,snapshot(['episode']),{},1002);
    const checkpoint={id,operationId:'valid-checkpoint',action:'checkpoint',positionMs:5};
    const ack=db.podcast(checkpoint);
    db.configure(empty,'podcast');
    const history=db.item(id), cursor=db.cursor();
    assert.equal(history.read,true); assert.equal(history.expiresAt,0);
    await audio.step();
    assert.equal(requests,0);
    await assert.rejects(audio.request('rec.audio',args),{status:404});
    const play=await playChunk(audio,'rec.play',{...args,session});
    assert.deepEqual(Buffer.from(play.data,'base64'),bytes);
    assert.equal(requests,1);
    await audio.request('rec.play',{id,ref,session,release:true});
    assert.deepEqual(readdirSync(root),[]);
    assert.deepEqual(db.item(id),history); assert.equal(db.cursor(),cursor);
    assert.deepEqual(db.receipt(checkpoint.operationId),ack);
    assert.deepEqual(db.podcast(checkpoint),ack);
  } finally { await audio.close(); }
});

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('real Library and audio lane enforce shared read lifetime at the exact deadline',{timeout:5000},async t=>{
  const fx=fixture(t); let {db}=fx, now=1000, requests=0, audio;
  const {root,bytes,snapshot,response,transport}=wavFixture(fx);
  const open=()=>createPodcastAudio(db,{root,now:()=>now,...transport,get:()=>{requests++;return response;}});
  try {
    db.configure(opml()); db.configure(opml(),'podcast');
    db.receive(source,snapshot(['archive']),{},now);
    audio=open(); await audio.step(); assert.equal(requests,0);
    db.receive(source,snapshot(['new']),{},now);
    const [id]=ids('new'), ref=db.item(id).audioRef;
    const args={id,ref,offset:0,length:124,version:''};
    await audio.step();
    assert.deepEqual(Buffer.from((await playChunk(audio,'rec.audio',args)).data,'base64'),bytes);
    db.read({operationId:'news-wav-read',read:true,scope:state(db).folders[0].id,cursor:db.cursor()});
    await audio.close(); db=fx.reopen(); audio=open();
    now+=day-1; fx.clock(now);
    assert.equal((await audio.request('rec.audio',args)).data,bytes.toString('base64'));
    now++; fx.clock(now); await audio.step();
    await assert.rejects(audio.request('rec.audio',args),{status:404});
    assert.deepEqual(readdirSync(root),[]); assert.equal(requests,1);
    assert.equal(db.item(id).read,true); assert.equal(db.item(id).positionMs,0);
    assert.equal(db.bodies([db.item(id).ref]).bodies[0].body,'notes');
  } finally { await audio?.close(); }
});

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('removing Podcasts ends retention even when News remains and the show is re-added',async t=>{
  const fx=fixture(t), {db}=fx, {root,snapshot,response,transport}=wavFixture(fx);
  const audio=createPodcastAudio(db,{root,...transport,now:()=>1000,get:()=>response});
  try {
    db.configure(opml()); db.configure(opml(),'podcast');
    db.receive(source,snapshot([]),{},1000);
    db.receive(source,snapshot(['episode']),{},1000);
    const [id,other]=ids('episode','news-read'), ref=db.item(id).audioRef, session='pinned-history';
    const args={id,ref,offset:0,length:124,version:''};
    await audio.step(); await playChunk(audio,'rec.play',{...args,session});
    const read={id,operationId:'read-retained',read:true};
    const ack=db.read(read);
    assert.equal(db.item(id).expiresAt,1000+day);
    db.configure(empty,'podcast');
    db.receive(source,snapshot(['news-read']),{},1000);
    db.read({id:other,operationId:'read-in-news',read:true});
    db.configure(opml(),'podcast');
    db.receive(source,null,{},1000);
    await assert.rejects(audio.request('rec.audio',args),{status:404});
    assert.equal(db.item(id).expiresAt,0); assert.equal(db.item(other).expiresAt,0);
    assert.equal(db.item(id).readAt,1000); assert.deepEqual(db.read(read),ack);
    assert.ok((await audio.request('rec.play',{...args,session})).data,'in-use history stays playable');
    await audio.request('rec.play',{id,ref,session,release:true});
    await audio.step();
    assert.deepEqual(readdirSync(root),[]);
  } finally { await audio.close(); }
});

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('adding a Podcast placement cannot inherit a read deadline written by older REC in News',t=>{
  const fx=fixture(t), {db}=fx;
  db.configure(opml()); fx.poll(); fx.poll('news-audio');
  const [id]=ids('news-audio');
  const intent={id,operationId:'legacy-news-read',read:true}, receipt=db.read(intent);
  // The previous REC assigned a media deadline to every read, even in News.
  db.atomic(()=>db.put({...db.item(id),expiresAt:1000+day}));
  db.configure(opml(),'podcast');
  db.receive(source,null,{},1000);
  assert.equal(db.item(id).readAt,1000);
  assert.equal(db.podcastAudio(id).expiresAt,0);
  assert.equal(db.item(id).eligible,false);
  assert.deepEqual(db.read(intent),receipt);
});

// @relation(RF-SWT-REC-POD-002, scope=line, role=Test)
test('an automatic transfer cannot publish across removal and re-add with the same enclosure',{timeout:5000},async t=>{
  const fx=fixture(t), {db}=fx, {root,bytes,snapshot,response,transport}=wavFixture(fx);
  const started=Promise.withResolvers(), finish=Promise.withResolvers();
  const replacement=Buffer.from(bytes); replacement[50]=128;
  let calls=0;
  const audio=createPodcastAudio(db,{root,...transport,get:()=>++calls===1 ? {...response,body:(async function*(){
    yield bytes.subarray(0,55); started.resolve(); yield await finish.promise;
  })()} : {...response,body:[replacement]}});
  try {
    db.configure(opml(),'podcast'); db.receive(source,snapshot([]),{},1000);
    db.receive(source,snapshot(['episode']),{},1000);
    const [id]=ids('episode'), ref=db.item(id).audioRef, args={id,ref,offset:0,length:124,version:''};
    await audio.step(); await started.promise;
    db.configure(empty,'podcast'); db.configure(opml(),'podcast');
    db.receive(source,null,{},1000);
    assert.equal(db.item(id).eligible,false);
    db.read({id,operationId:'unread-after-resubscribe',read:false});
    assert.equal(db.item(id).eligible,true); assert.equal(db.item(id).audioRef,ref);
    finish.resolve(bytes.subarray(55));
    for (let i=0;i<200 && readdirSync(root).some(name=>name.endsWith('.part'));i++) await delay(5);
    assert.deepEqual(readdirSync(root),[],'the superseded transfer must not install a copy');
    await audio.step();
    assert.deepEqual(Buffer.from((await playChunk(audio,'rec.audio',args)).data,'base64'),replacement);
    assert.equal(calls,2);
  } finally { finish.resolve(); await audio.close(); }
});

// @relation(RF-SWT-HELM-POD-001, scope=line, role=Test)
test('versioned Up Next, backward seek, completion and lost acknowledgement across restart',t=>{
  const fx=fixture(t); let {db}=fx;
  db.configure(opml(),'podcast'); fx.poll(); fx.poll('a','b','c');
  const [a,b,c]=ids('a','b','c');
  const cmd=(id,action,operationId,fields={})=>db.podcast({id,action,operationId,...fields});
  const order=()=>[a,b,c].map(id=>db.item(id).queueIndex);
  const added=cmd(a,'enqueue','queue-add-a',{queueVersion:0});
  assert.equal(added.queueVersion,1);
  assert.equal(cmd(a,'enqueue','queue-add-a-noop',{queueVersion:1}).cursor,added.cursor);
  assert.throws(()=>cmd(b,'enqueue','queue-stale',{queueVersion:0}),{status:409});
  cmd(b,'enqueue','queue-add-b',{queueVersion:1}); cmd(c,'enqueue','queue-add-c',{queueVersion:2});
  assert.throws(()=>cmd(a,'move','queue-bad-anchor',{queueVersion:3,beforeId:'8'.repeat(64)}),{status:409});
  assert.equal(config(db).queueVersion,3);
  assert.deepEqual(cmd(a,'enqueue','queue-add-a',{queueVersion:0}),added);
  cmd(c,'move','queue-order',{queueVersion:3,beforeId:a}); assert.deepEqual(order(),[2,3,1]);
  cmd(a,'move','queue-to-end',{queueVersion:4,beforeId:''}); assert.deepEqual(order(),[3,2,1]);
  cmd(a,'checkpoint','playing-first',{positionMs:800});
  fx.clock(2000); cmd(a,'checkpoint','playing-seek',{positionMs:10});
  assert.equal(db.item(a).positionMs,0); assert.equal(db.item(a).listenedAt,2000); assert.equal(db.item(a).read,false);
  const operationId='playing-end', cursor=db.sync().cursor;
  const ack=cmd(a,'complete',operationId);
  assert.deepEqual(ack,{id:a,operationId,action:'complete',accepted:true,cursor:db.sync().cursor,queueVersion:6});
  assert.ok(db.sync(cursor).rows.some(r=>r.id===a && r.read && r.queueIndex===0));
  db=fx.reopen();
  assert.deepEqual(db.receipt(operationId),ack);
  cmd(c,'remove','queue-remove-c',{queueVersion:6}); assert.deepEqual(order(),[0,1,0]);
  fx.clock(3000); assert.deepEqual(cmd(a,'complete',operationId),ack);
  assert.equal(db.item(a).completedAt,2000); assert.equal(db.item(a).expiresAt,2000+day);
  assert.equal(db.item(a).positionMs,0); assert.equal(config(db).queueVersion,7);
  assert.throws(()=>db.read({id:a,read:false,operationId}),{status:409});
  assert.throws(()=>cmd(a,'checkpoint','invalid-pos',{positionMs:-1}),{status:400});
  assert.throws(()=>cmd(a,'complete','extraneous-field',{positionMs:0}),{status:400});
  db.db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'failure'); END");
  assert.throws(()=>cmd(b,'complete','rollback-queue'));
  assert.equal(db.item(b).read,false); assert.deepEqual(order(),[0,1,0]); assert.equal(config(db).queueVersion,7);
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('legacy News with current document validators refreshes audio once without reinitializing News or receipts',async t=>{
  const fx=fixture(t), path=join(fx.file,'..','legacy.sqlite'), raw=new DatabaseSync(path);
  raw.exec(`CREATE TABLE identity(epoch TEXT PRIMARY KEY);
    INSERT INTO identity VALUES('00000000-0000-0000-0000-000000000000');
    CREATE TABLE sources(id TEXT PRIMARY KEY,url TEXT,active INTEGER,due INTEGER,etag TEXT,modified TEXT,failures INTEGER DEFAULT 0);
    CREATE TABLE changes(seq INTEGER PRIMARY KEY,id TEXT,data TEXT);
    CREATE TABLE current(id TEXT PRIMARY KEY,seq INTEGER);
    CREATE TABLE receipts(op TEXT PRIMARY KEY,payload TEXT,result TEXT);`);
  raw.exec('CREATE TABLE document_upgrades(profile TEXT PRIMARY KEY)');
  raw.prepare('INSERT INTO document_upgrades VALUES(?)').run(episodes('legacy')[0].profile);
  const staleEtag='"same-feed"', modified='Wed, 31 Dec 1969 00:00:00 GMT';
  raw.prepare('INSERT INTO sources VALUES(?,?,1,5000,?,?,0)').run(source.id,url,staleEtag,modified);
  const retryUrl='https://retry.invalid/feed', [retry]=subscriptions(opml().replaceAll(url,retryUrl));
  raw.prepare('INSERT INTO sources VALUES(?,?,1,9000,?,?,2)').run(retry.id,retryUrl,staleEtag,modified);
  const [id]=ids('legacy');
  for (const row of [{type:'config',id:'config',status:'configured'},
    {type:'source',id:source.id,title:'News',active:true,folders:[],success:500,failed:false},
    {type:'item',id,source:source.id,ref:'7'.repeat(64),read:false},
    {type:'source',id:retry.id,title:'Retry',active:true,folders:[],success:500,failed:true}]) {
    const {lastInsertRowid}=raw.prepare('INSERT INTO changes(id,data) VALUES(?,?)').run(row.id,JSON.stringify(row));
    raw.prepare('INSERT INTO current VALUES(?,?)').run(row.id,lastInsertRowid);
  }
  const receipt={operationId:'legacy-receipt',id,read:false,accepted:true,cursor:'00000000-0000-0000-0000-000000000000:3'};
  raw.prepare('INSERT INTO receipts VALUES(?,?,?)').run(receipt.operationId,JSON.stringify({operationId:receipt.operationId,id,read:false}),JSON.stringify(receipt));
  raw.close();
  let db=new Library(path); t.after(()=>db.close());
  assert.equal(state(db).newsKnown,true); assert.equal(state(db).podcastKnown,false);
  assert.equal(config(db).podcastStatus,'setup');
  const checks=[];
  const publisher=async (target,headers)=>{
    checks.push([target,headers]);
    return {url:target,status:headers['If-None-Match']===staleEtag ? 304 : 200,
      headers:{etag:staleEtag,'last-modified':modified},bytes:Buffer.from(xml('legacy','new'))};
  };
  await collect(db,1000,publisher);
  await collect(db,5000,publisher); // With stale validators the publisher would return 304 here.
  assert.deepEqual(checks,[[url,{}]]);
  assert.equal(db.item(id).audioMime,'audio/mpeg'); assert.ok(db.item(id).audioRef);
  assert.equal(db.item(id).read,false); assert.equal(db.item(ids('new')[0]).read,false);
  assert.equal(db.item(id).positionMs,0);
  assert.deepEqual(db.read({operationId:receipt.operationId,id,read:false}),receipt);
  assert.equal(db.sync(receipt.cursor).reset,false);
  db.close(); db=new Library(path);
  assert.deepEqual(db.due(8999),[]);
  await collect(db,9000,publisher);
  await collect(db,901000,publisher);
  assert.deepEqual(checks,[[url,{}],[retryUrl,{}],[url,{'If-None-Match':staleEtag,'If-Modified-Since':modified}]]);
  assert.equal(db.item(id).read,false);
});
