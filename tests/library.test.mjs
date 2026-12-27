import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Library } from '../source/library.mjs';
import { subscriptions,feed } from '../source/feeds.mjs';
const opml = '<opml><body><outline text="News"><outline xmlUrl="https://example.org/feed"/></outline></body></opml>';
const [s] = subscriptions(opml);
const articles = n => feed(`<feed>${Array.from({length:n},(_,i)=>`<entry><id>${i}</id><content>item ${i}</content></entry>`).join('')}</feed>`,s.url);
function fixture(t,n=1) {
  const dir = mkdtempSync(join(tmpdir(),'rec-'));
  const file = join(dir,'library.sqlite');
  let lib = new Library(file);
  t.after(()=>{lib.close();rmSync(dir,{recursive:true});});
  lib.configure(opml); lib.receive(s,articles(n),{},1000);
  return {lib,reopen(){lib.close();return lib=new Library(file);}};
}
// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('server schedule: rebase due times on success, not client reads or restart',t=>{
  const fx=fixture(t); let db=fx.lib;
  assert.equal(db.due(900999).length,0); assert.equal(db.due(901000).length,1);
  db.schedule('{"refreshIntervalMinutes":5}');
  assert.equal(db.due(300999).length,0);
  assert.equal(db.due(301000).length,1);
  db.receive(s,null,{},301000);
  db=fx.reopen();
  for (const bad of ['','null','{}','{"refreshIntervalMinutes":0}','{"refreshIntervalMinutes":1.5}',
    '{"refreshIntervalMinutes":1441}','{"refreshIntervalMinutes":"10"}']) assert.throws(()=>db.schedule(bad));
  const page=db.sync(); db.bodies([page.rows.find(r=>r.type==='item').ref]); db.sync(page.cursor);
  assert.equal(db.due(600999).length,0);
  const [source]=db.due(601000); assert.ok(source);
  db.fail(source,601000,1800000);
  db.schedule('{"refreshIntervalMinutes":1}');
  assert.equal(db.due(2400999).length,0); assert.equal(db.due(2401000).length,1);
  db.receive(s,null,{},2401000);
  assert.equal(db.due(2460999).length,0); assert.equal(db.due(2461000).length,1);
});
// @relation(RF-SWT-REC-003, scope=line, role=Test)
test('bounded consistent snapshot, ordered deltas, foreign cursor reset and stable content',t=>{
  const {lib}=fixture(t,140);
  let page=lib.sync(), rows=[...page.rows];
  assert.ok(page.more && page.snapshot);
  lib.receive(s,articles(141),{},2000);
  while(page.more){page=lib.sync(page.cursor);rows.push(...page.rows);}
  assert.equal(rows.filter(x=>x.type==='item').length,140);
  const delta=lib.sync(page.cursor);
  assert.equal(delta.rows.filter(x=>x.type==='item').length,1);
  assert.equal(lib.sync(delta.cursor).rows.length,0);
  for (const bad of ['unknown',delta.cursor+'999']) assert.equal(lib.sync(bad).reset,true);
  const item=rows.find(x=>x.type==='item');
  assert.equal(lib.bodies([item.ref]).bodies[0].body,'item 0');
  assert.equal(lib.item(item.id).id,item.id);
  assert.throws(()=>lib.item(s.id),{status:404});
});
// @relation(RF-SWT-REC-003, scope=line, role=Test)
test('read receipt survives restart and late replay; rollback, stale bulk action, unsubscribe',t=>{
  const fx=fixture(t); let db=fx.lib;
  const item=db.sync().rows.find(x=>x.type==='item');
  const cmd={operationId:'read-00000000001',id:item.id,read:true};
  const receipt=db.read(cmd); const boundary=db.sync().cursor;
  db=fx.reopen(); assert.deepEqual(db.receipt(cmd.operationId),receipt);
  db.receive(s,[{...articles(1)[0],body:'correction'}],{},2000);
  assert.equal(db.item(item.id).read,true);
  db.read({...cmd,operationId:'read-00000000002',read:false});
  assert.deepEqual(db.read(cmd),receipt); assert.equal(db.item(item.id).read,false);
  assert.throws(()=>db.read({...cmd,read:false}),{status:409});
  const bulk={operationId:'bulk-00000000003',scope:s.id,cursor:boundary,read:true};
  assert.throws(()=>db.read(bulk),{status:409});
  db.read({...bulk,cursor:db.sync().cursor}); assert.equal(db.item(item.id).read,true);
  db.configure('<bad>'); assert.equal(db.due(1e12).length,1);
  db=fx.reopen(); db.configure(undefined);
  assert.equal(db.get('config').status,'invalid'); assert.equal(db.due(1e12).length,1);
  assert.equal(db.item(item.id).read,true);
  db.configure('<opml><body/></opml>'); assert.equal(db.due(1e12).length,0);
  db.configure(opml); assert.equal(db.item(item.id).read,true);
  assert.throws(()=>db.receipt('missing-00000000'),{status:404});
  db.db.exec("CREATE TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'failure'); END");
  assert.throws(()=>db.read({...cmd,operationId:'read-00000000004',read:false}));
  assert.equal(db.item(item.id).read,true);
});
