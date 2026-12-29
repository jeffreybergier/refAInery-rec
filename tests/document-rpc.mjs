// Real REC process through NOC's registered module peer, no live providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import {assembled} from './assembled.mjs';

// @relation(RF-SW-TEST-REC-DOC-001, RF-SW-TEST-REC-DOC-002, RF-SW-TEST-REC-DOC-003, scope=line, role=Test)
test('registered REC producer RPC preserves the doc-v1 wire and verifies selectors', {timeout:15000}, async t=>{
  const {hub,close,id}=await assembled(); t.after(close);
  const call=(method,params)=>hub.callModule('rec',method,{format:'doc-v1',...params});
  const {result:sync}=await call('rec.sync',{});
  const {ref,document}=sync.rows.find(row=>row.id===id);
  assert.equal(document.profile,'rf-md-1');
  assert.ok(!('markdown' in document));
  const {result:first}=await call('rec.bodies',{refs:[ref]});
  const body=first.bodies[0].document;
  assert.deepEqual(body,{...document,offset:0,nextOffset:null,markdown:body.markdown});
  assert.match(body.markdown,/京都/);
  assert.deepEqual((await call('rec.bodies',{refs:[ref],revision:document.revision,offset:'0'})).result,first);
  assert.equal((await call('rec.bodies',{refs:[ref],offset:'0'})).status,400);
  assert.equal((await call('rec.bodies',{refs:[ref],revision:'0'.repeat(64),offset:0})).status,409);
  assert.equal((await call('rec.media',{id,ref:'0'.repeat(64),asset:'a'.repeat(64)})).status,404);
});

// @relation(RF-SW-TEST-REC-DOC-004, scope=line, role=Test)
test('document selectors cannot authorize media acquisition or playback', {timeout:15000}, async t=>{
  const {hub,close,id}=await assembled(); t.after(close);
  const before=(await hub.callModule('rec','rec.sync',{})).result;
  const operationId='media-action-rejected';
  const params={id,format:'doc-v1',operationId};
  assert.deepEqual((await hub.callModule('rec','rec.catalog',params)).result,{error:'invalid_request'});
  for (const method of ['rec.description','rec.acquire','rec.play','rec.audio']) {
    assert.equal((await hub.callModule('rec',method,params)).status,404);
  }
  assert.equal((await hub.callModule('rec','rec.receipt',{operationId})).status,404);
  assert.deepEqual((await hub.callModule('rec','rec.sync',{})).result,before);
});
