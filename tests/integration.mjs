// Requires the sibling HELM/NOC sources, but no built app or real credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assembled } from './assembled.mjs';

// @relation(RF-SYST-REC-002, RF-SWT-REC-004, scope=line, role=Test)
test('independent local and protected readers: receipt, replay and incremental changes', {timeout:15000}, async t=>{
  const app=await assembled(); t.after(app.close);
  const {local,remote,pat,id}=app;
  const call=async(origin,path,body,status=200)=>{
    const headers={Origin:origin};
    if (origin===remote) headers.Authorization='Bearer '+pat;
    if (body) Object.assign(headers,{'Content-Type':'application/json','X-Refainery-Request':'rec-read'});
    const r=await fetch(`${origin}/api/rec/${path}`,{headers,method:body?'POST':'GET',body:JSON.stringify(body)});
    assert.equal(r.status,status);
    if (status===200) return r.json();
  };
  const [a,b]=await Promise.all([call(local,'sync'),call(remote,'sync')]);
  assert.deepEqual(a,b);
  assert.equal(a.rows.filter(r=>r.type==='item').length,2);
  const ref=a.rows.find(r=>r.id===id).ref;
  assert.match((await call(remote,'bodies?refs='+ref)).bodies[0].body,/京都/);
  const cmd={id,operationId:randomUUID(),read:true};
  const lookup='receipt?operationId='+cmd.operationId;
  await call(remote,lookup,undefined,404);
  const receipt=await call(remote,'read',cmd);
  assert.deepEqual(await call(local,lookup),receipt);
  const delta=await call(local,'sync?cursor='+a.cursor);
  assert.equal(delta.rows.length,1);
  assert.equal(delta.rows[0].read,true);
  assert.equal(delta.rows[0].ref,ref);
  assert.ok(!('body' in delta.rows[0]));
  await call(local,'read',{...cmd,operationId:randomUUID(),read:false});
  assert.deepEqual(await call(remote,'read',cmd),receipt);
  await call(local,'read',{...cmd,read:false},409);
  const catchup=await call(remote,'sync?cursor='+b.cursor);
  assert.deepEqual(catchup.rows.map(r=>r.read),[true,false]);
  assert.equal((await call(local,'item?id='+id)).read,false);
  assert.deepEqual((await call(local,'sync?cursor='+catchup.cursor)).rows,[]);
});
