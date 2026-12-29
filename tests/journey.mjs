import { assembled } from './assembled.mjs';
import { match, withBrowser } from '../../refAInery-helm/source/tests/system/browser.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { checkoutPath } from '../source/paths.mjs';
const dir=process.argv[2] && checkoutPath(process.argv[2]);
const shots=dir || (process.env.REC_TEST_SHOTS && checkoutPath(process.env.REC_TEST_SHOTS));
const app=await assembled(dir);
try {
  const {local,remote,pat,id,hub}=app;
  const item=async()=> (await fetch(`${local}/api/rec/item?id=${id}`)).json();
  async function wait(read) {
    for (let i=0;i<80;i++) {
      if ((await item()).read===read) return;
      await delay(150);
    }
    throw Error(`Read state failed to converge to ${read}`);
  }
  assert.equal((await item()).read,false);
  if (dir) {
    console.log('Isolated iOS fixture',new URL(remote).port,'ready');
    await new Promise(resolve=>process.once('SIGUSR1',resolve));
  }
  let connected=true, bodies=0;
  const operations=[];
  const relay={callModule(role,method,input) {
    if (method==='rec.read' || method==='rec.receipt') operations.push({method,input});
    if (!connected) return {status:503};
    if (method==='rec.bodies') ++bodies;
    return hub.callModule(role,method,input);
  }};
  // @relation(RF-SYST-REC-001, RF-SYST-REC-002, scope=line, role=Test)
  await withBrowser(async({driver:d})=>{
    async function capture(name) {
      if (shots) await writeFile(join(shots,name+'.png'),(await d.capture()).png);
    }
    await d.label('News & media'); await capture('factory');
    const control=text=>d.wait(s=>match(s,text,'controls')?.disabled===false,text);
    await d.click('Use Cleanroom'); await control('Use After Hours'); await capture('cleanroom');
    await d.click('Use After Hours'); await control('Use Cleanroom');
    await d.click('REC'); await d.label('Podcasts'); await d.click('News');
    const leafLabels=s=>s.labels.filter(l=>l.screen===s.leaf).map(l=>l.text);
    const collections=async()=>{
      const sources=await d.wait(s=>leafLabels(s).filter(t=>t==='2').length===4,'News collection and feed unread counts');
      const labels=leafLabels(sources);
      const names=['All articles','Unread','History','Science','evening wire','Weekend Journal'];
      assert.deepEqual(labels.filter(t=>names.includes(t)),names);
      assert.deepEqual(labels.filter(t=>/^\d+$/.test(t)),['2','2','0','2','0','2']);
      assert.ok(!labels.some(t=>t.includes(' · 2 unread')));
      assert.ok(!sources.controls.some(c=>c.text==='Refresh'));
    };
    await collections(); await capture('subscriptions');
    await d.click('Use Cleanroom'); await control('Use After Hours');
    await collections(); await capture('subscriptions-cleanroom');
    await d.click('Science'); await d.label('Morning in Kyoto'); await d.label('Evening edition');
    await d.click('< Back'); await collections();
    await d.click('Use After Hours'); await control('Use Cleanroom');
    await d.click('Weekend Journal');
    const articles=await d.label('Morning in Kyoto');
    assert.ok(!articles.controls.some(c=>c.text==='Refresh'));
    assert.ok(articles.controls.some(c=>c.text==='Mark all read'));
    await capture('articles'); await d.click('Morning in Kyoto');
    await d.label('First light'); await d.label('京都の朝');
    await wait(true);
    const route=await d.fragment();
    assert.equal(route,'#/rec/items/'+id);
    await capture('browser');
    console.log('WASM read committed');
    await d.resize(1050); await d.label('First light'); await d.resize(390);
    await d.click('Mark unread'); await wait(false);
    await d.fresh(route,async fresh=>{await fresh.label('First light');await delay(2400);assert.equal((await item()).read,false);});
    assert.equal(bodies,2,'one hydration for each independent reader');
    if (dir) {
      console.log('Ready for iOS to open the article');
      await new Promise(resolve=>process.once('SIGUSR1',resolve));
    } else {
      const response=await fetch(remote+'/api/rec/read',{method:'POST',headers:{Authorization:'Bearer '+pat,
        Origin:remote,'Content-Type':'application/json','X-RefAInery-Request':'rec-read'},body:JSON.stringify({id,read:true,operationId:randomUUID()})});
      assert.equal(response.status,200);
    }
    await wait(true); await control('Mark unread');
    connected=false;
    await d.label('Offline · Cached articles');
    const offlineStart=operations.length;
    await d.click('Mark unread');
    // A queued change takes precedence over the offline footer.
    await d.label('Reading state pending'); await control('Mark read');
    const offlineWrite=()=>operations.slice(offlineStart).find(e=>e.method==='rec.read');
    await d.wait(offlineWrite,'unread write attempted against the disconnected relay');
    const {operationId}=offlineWrite().input;
    const unread={id,read:false,operationId};
    assert.ok(operationId);
    assert.deepEqual(offlineWrite().input,unread);
    assert.equal((await item()).read,true);
    await d.reload(); await d.follow(route); await d.label('First light');
    await d.label('Reading state pending'); await control('Mark read');
    assert.equal((await item()).read,true);
    const recoveryStart=operations.length;
    connected=true; await wait(false);
    await d.wait(s=>match(s,'Mark read','controls')?.disabled===false &&
      !match(s,'Reading state pending') && !match(s,'Offline · Cached articles'),'confirmed unread after reconnect');
    assert.deepEqual(operations.slice(recoveryStart),[
      {method:'rec.receipt',input:{operationId}},{method:'rec.read',input:unread}
    ],'check the exact receipt before replaying the one durable unread operation');
    assert.equal(bodies,2,'no body transfer for read changes or warm reload');
    console.log('Second client read seen on WASM; WASM offline unread survived reload and synchronized');
    if (dir) await new Promise(resolve=>process.once('SIGUSR1',resolve));
  },{rec:relay});
} finally { await app.close(); }
