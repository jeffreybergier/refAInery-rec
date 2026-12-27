import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { connect } from '../source/peer.mjs';

// @relation(RF-SWT-REC-001, scope=line, role=Test)
test('authenticate and register before serving bounded v2 requests', async t => {
  const hub = new WebSocketServer({ host:'127.0.0.1', port:0 });
  t.after(() => hub.close());
  await once(hub,'listening');
  const key = randomBytes(32).toString('hex');
  const closed = connect(hub.address().port,key,async (method,p) => {
    if (method !== 'rec.sync') throw Object.assign(new Error('private'),{status:404});
    return p;
  });
  const [ws,request] = await once(hub,'connection');
  t.after(() => ws.terminate());
  assert.equal(request.url,'/modules/rec');
  assert.ok(request.headers.authorization === `Bearer ${key}`);
  assert.equal(ws.protocol,'refainery.module.v2');
  const next = async () => JSON.parse((await once(ws,'message'))[0]);
  const send = obj => ws.send(JSON.stringify({ jsonrpc:'2.0',...obj }));
  const first = await next();
  assert.equal(first.method,'noc.register');
  send({id:first.id,result:{registered:true}});
  send({id:'one',method:'rec.sync',params:{cursor:'x'}});
  assert.deepEqual((await next()).result,{cursor:'x'});
  send({id:'two',method:'other'});
  const error = (await next()).error;
  assert.equal(error.data.status,404);
  assert.doesNotMatch(error.message,/private/);
  ws.close(); await closed;
});
