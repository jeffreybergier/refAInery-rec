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
    if (body) Object.assign(headers,{'Content-Type':'application/json','X-RefAInery-Request':'rec-read'});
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

// @relation(RF-SWT-MEDIA-REC-010, RF-SWT-MEDIA-REC-019, scope=line, role=Test)
test('NOC serves the retained REC catalog and exact file range without provider credentials',{timeout:15000},async t=>{
  const app=await assembled(undefined,{mediaFixture:true}); t.after(app.close);
  const {local,remote,pat}=app;
  const get=(path,headers)=>fetch(`${remote}/api/rec/${path}`,{headers:{Authorization:`Bearer ${pat}`,...headers}});
  const response=await get('catalog');
  assert.equal(response.status,200);
  const {rows}=await response.json();
  const {file}=rows.find(row=>row.type==='video');
  assert.equal(rows[0].completeBytes,4);
  const path=`file?id=${file.id}&revision=${file.revision}`;
  const range=await get(path,{Range:'bytes=1-2'});
  assert.equal(range.status,206);
  assert.equal(range.headers.get('Content-Range'),'bytes 1-2/4');
  assert.equal(await range.text(),'bc');
  const beyond=await get(path,{Range:'bytes=4-4'});
  assert.equal(beyond.status,416);
  assert.equal(beyond.headers.get('Content-Range'),'bytes */4');
  const control=await fetch(`${local}/api/rec/control`,{method:'POST',headers:{Origin:local,
    'Content-Type':'application/json','x-refainery-request':'rec-control'},body:JSON.stringify({
    operationId:randomUUID(),action:'remove',id:file.id,revision:file.revision,
  })});
  assert.equal(control.status,200);
  assert.equal((await get(path,{Range:'bytes=0-0'})).status,404);
});
