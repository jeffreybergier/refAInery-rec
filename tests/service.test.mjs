import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { DatabaseSync } from 'node:sqlite';
import { Library } from '../source/library.mjs';
import { feed, subscriptions } from '../source/feeds.mjs';

const checkout=join(import.meta.dirname,'..');
// @relation(RF-SWT-REC-001, scope=line, role=Test)
test('reject missing or absolute data roots before creating state',t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const config=join(root,'config'), state=join(root,'state');
  const cfg=relative(checkout,config), db=relative(checkout,state);
  for (const [configDir,stateDir] of [[config,db],[cfg,state],['',db],[cfg,'']]) {
    const result=spawnSync(process.execPath,['source/main.mjs'],{cwd:checkout,timeout:3000,env:{
      REFAINERY_CONFIG_DIR:configDir,REFAINERY_STATE_DIR:stateDir,XDG_CONFIG_HOME:config,XDG_STATE_HOME:state
    }});
    assert.equal(result.status,1);
    assert.equal(existsSync(state),false);
    assert.ok(!result.stderr.toString().includes(root));
  }
});

// @relation(RF-SWT-REC-001, RF-SWT-REC-POD-001, scope=line, role=Test)
test('isolated process: setup, independent configuration reload and no private listener',{timeout:10000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const hub=new WebSocketServer({host:'127.0.0.1',port:0}); await once(hub,'listening'); t.after(()=>hub.close());
  const dir=join(root,'cfg','rec'); mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,'module.key'),randomBytes(32).toString('hex'),{mode:0o600});
  writeFileSync(join(dir,'settings.json'),'{"refreshIntervalMinutes":25}');
  // Deliberately start in tests/, not the checkout root.
  const proc=spawn(process.execPath,['../source/main.mjs'],{cwd:import.meta.dirname,env:{
    REFAINERY_CONFIG_DIR:relative(checkout,join(root,'cfg')),
    REFAINERY_STATE_DIR:relative(checkout,join(root,'state')),
    REFAINERY_NOC_MODULE_PORT:String(hub.address().port)
  }});
  t.after(()=>proc.kill());
  const [ws]=await Promise.race([once(hub,'connection'),once(proc,'exit').then(()=>{throw Error('startup failed');})]);
  const receive=async()=>JSON.parse((await once(ws,'message'))[0]);
  const send=msg=>ws.send(JSON.stringify({jsonrpc:'2.0',...msg}));
  send({id:(await receive()).id,result:{registered:true}});
  const config=async()=>{send({method:'rec.sync',id:'x'});return (await receive()).result.rows.find(r=>r.type==='config');};
  assert.equal((await config()).status,'setup');
  assert.equal((await config()).podcastStatus,'setup');
  // No cookie or extractor setup is needed to register or serve the catalog.
  send({method:'rec.catalog',id:'catalog',params:{cursor:null}});
  assert.equal((await receive()).result.rows[0].kind,'sync');
  ws.send('{"jsonrpc":"2.0","id":"duplicate","method":"rec.catalog","params":{"cursor":null,"\\u0063ursor":null}}');
  assert.deepEqual((await receive()).result,{error:'invalid_request'});
  const competing=spawnSync(process.execPath,['../source/main.mjs'],{cwd:import.meta.dirname,env:{
    REFAINERY_CONFIG_DIR:relative(checkout,join(root,'cfg')),
    REFAINERY_STATE_DIR:relative(checkout,join(root,'state')),
    REFAINERY_NOC_MODULE_PORT:String(hub.address().port)
  },timeout:3000});
  assert.equal(competing.status,1);
  const db=new DatabaseSync(join(root,'state','rec','library.sqlite'),{readOnly:true});
  t.after(()=>db.close());
  const interval=()=>db.prepare('SELECT minutes FROM schedule').get().minutes;
  assert.equal(interval(),25);
  writeFileSync(join(dir,'settings.json'),'{"refreshIntervalMinutes":7}');
  writeFileSync(join(dir,'subscriptions.opml'),'<opml><body/></opml>');
  proc.kill('SIGHUP');
  for(let i=0;i<25 && (await config()).newsStatus!=='configured';i++) await new Promise(r=>setTimeout(r,40));
  assert.equal((await config()).status,'configured');
  assert.equal((await config()).podcastStatus,'setup');
  assert.equal(interval(),7);
  writeFileSync(join(dir,'podcasts.opml'),'<opml><body>');
  proc.kill('SIGHUP');
  for(let i=0;i<25 && (await config()).podcastStatus!=='invalid';i++) await new Promise(r=>setTimeout(r,40));
  assert.equal((await config()).newsStatus,'configured');
  assert.equal((await config()).podcastStatus,'invalid');
  writeFileSync(join(dir,'podcasts.opml'),'<opml><body/></opml>');
  proc.kill('SIGHUP');
  for(let i=0;i<25 && (await config()).podcastStatus!=='configured';i++) await new Promise(r=>setTimeout(r,40));
  assert.equal((await config()).podcastStatus,'configured');
  send({method:'rec.refresh',id:'forbidden'});
  assert.equal((await receive()).error.data.status,404);
  proc.kill();assert.deepEqual(await once(proc,'exit'),[0,null]);
});

// @relation(RF-SWT-HELM-POD-001, RF-SWT-REC-POD-002, scope=line, role=Test)
test('isolated process dispatches podcast mutations, receipts and audio methods over the REC peer',{timeout:10000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-wire-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const hub=new WebSocketServer({host:'127.0.0.1',port:0}); await once(hub,'listening'); t.after(()=>hub.close());
  const config=join(root,'cfg','rec'), state=join(root,'state','rec');
  for (const dir of [config,state]) mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(config,'module.key'),randomBytes(32).toString('hex'),{mode:0o600});
  const opml='<opml><body><outline xmlUrl="https://fixture.invalid/"/></body></opml>';
  const [source]=subscriptions(opml), [item]=feed('<feed><entry><id>fixture</id><title>Episode</title></entry></feed>',source.url);
  const newsOpml=opml.replace('fixture.invalid','news.invalid'), [news]=subscriptions(newsOpml);
  const [newsItem]=feed(`<rss><channel><item><guid>news-audio</guid><title>News audio</title><description>Storage fixture</description>
    <enclosure url="http://127.0.0.1/episode.wav" type="audio/wav" length="124"/>
    </item></channel></rss>`,news.url); // No network even if the destination guard is reached.
  writeFileSync(join(config,'podcasts.opml'),opml);
  writeFileSync(join(config,'subscriptions.opml'),newsOpml);
  const path=join(state,'library.sqlite'); writeFileSync(path,'',{mode:0o600});
  const db=new Library(path);
  try {
    const now=Date.now();
    db.configure(opml,'podcast'); db.receive(source,[item],{},now);
    db.configure(newsOpml); db.receive(news,[],{},now); db.receive(news,[newsItem],{},now);
  } finally {db.close();}
  const proc=spawn(process.execPath,['source/main.mjs'],{cwd:checkout,env:{
    REFAINERY_CONFIG_DIR:relative(checkout,join(root,'cfg')),
    REFAINERY_STATE_DIR:relative(checkout,join(root,'state')),
    REFAINERY_NOC_MODULE_PORT:String(hub.address().port),
  }});
  t.after(()=>proc.kill());
  const [ws]=await Promise.race([once(hub,'connection'),once(proc,'exit').then(()=>{throw Error('startup failed');})]);
  const receive=async()=>JSON.parse((await once(ws,'message'))[0]);
  const send=msg=>ws.send(JSON.stringify({jsonrpc:'2.0',...msg}));
  send({id:(await receive()).id,result:{registered:true}});
  async function call(method,params) { send({method,id:method,params}); return receive(); }
  const {result:usage,error}=await call('rec.storage',{});
  assert.equal(error,undefined);
  assert.ok(usage.news>0,JSON.stringify(usage));
  assert.equal(usage.podcasts,0); assert.equal(usage.youtube,0);
  assert.equal((await call('rec.purge',{category:'news',basis:usage.audioBasis})).error.data.status,400);
  assert.deepEqual((await call('rec.purge',{category:'youtube',basis:usage.videoBasis})).result,usage);
  assert.deepEqual((await call('rec.purge',{category:'podcasts',basis:usage.audioBasis})).result,usage);
  const operationId='wire-resume', id=item.id;
  const {result:ack}=await call('rec.podcast',{operationId,id,action:'checkpoint',positionMs:300});
  assert.equal(ack?.accepted,true); assert.equal(ack.action,'checkpoint');
  assert.deepEqual((await call('rec.receipt',{operationId})).result,ack);
  ws.send(`{"jsonrpc":"2.0","id":"duplicate","method":"rec.podcast","params":{"id":"${id}","operationId":"wire-duplicate","action":"checkpoint","positionMs":10,"positionMs":11}}`);
  assert.equal((await receive()).error.data.status,400);
  const {result:history}=await call('rec.item',{id});
  assert.equal(history.positionMs,0); /* No eligible duration; still record the listen. */
  assert.ok(history.listenedAt);
  const ref='a'.repeat(64), session='fixture-session';
  assert.equal((await call('rec.audio',{id,ref,offset:0,length:1,version:''})).error.data.status,404);
  assert.deepEqual((await call('rec.play',{id,ref,session,release:true})).result,{id,ref,session,released:true});
  const {result:{rows}}=await call('rec.sync',{});
  const newsRow=rows.find(row=>row.id===newsItem.id);
  assert.equal(newsRow.audioMime,'audio/wav'); assert.equal(newsRow.read,false);
  assert.equal(rows.find(row=>row.id===news.id).podcastKnown,false);
  const playable={id:newsItem.id,ref:newsRow.audioRef,offset:0,length:124,version:''};
  assert.equal((await call('rec.audio',playable)).error.data.status,404);
  const denied=await call('rec.play',{...playable,session});
  assert.equal(denied.error?.data.status,404);
  const deniedOp='wire-news-checkpoint';
  assert.equal((await call('rec.podcast',{id:newsItem.id,operationId:deniedOp,action:'checkpoint',positionMs:5})).error.data.status,404);
  assert.equal((await call('rec.receipt',{operationId:deniedOp})).error.data.status,404);
  assert.deepEqual((await call('rec.receipt',{operationId})).result,ack);
  proc.kill();assert.deepEqual(await once(proc,'exit'),[0,null]);
});
