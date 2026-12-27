import assert from 'node:assert/strict';
import test from 'node:test';
import { Library } from '../source/library.mjs';
import { collect, download, publicAddress, media } from '../source/collector.mjs';

// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('public addresses only, including redirects and mapped addresses',async()=>{
  for(const address of ['::','::1','::ffff:127.0.0.1','100.80.2.1','169.254.169.254','10.0.0.1','fe80::2','fd00::1','192.168.1.1']) assert.equal(publicAddress(address),false,address);
  assert.ok(publicAddress('1.1.1.1'));
  let calls=0;
  await assert.rejects(download('https://example.org',{},async()=>[{address:'1.1.1.1',family:4}],async()=>{
    calls++;return {status:301,headers:{location:'http://127.0.0.1/'}};
  }));
  assert.equal(calls,1);
  await assert.rejects(download('https://example.org',{},async()=>[{address:'::1',family:6}],()=>assert.fail()));
});
// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('conditional acquisition, isolated failure, 304 and retained validators',async t=>{
  const db=new Library(':memory:'); t.after(()=>db.close());
  db.configure('<opml><body><outline xmlUrl="https://a.example/"/><outline xmlUrl="https://b.example/"/></body></opml>');
  await collect(db,1,async url=>url.includes('b.example') ? {status:429,headers:{'retry-after':'120'}} :
    {status:200,url,headers:{etag:'a'},bytes:Buffer.from('<feed><entry><id>one</id><content>hi</content></entry></feed>')});
  const snap=db.sync(); assert.equal(snap.rows.filter(r=>r.failed).length,1);
  assert.equal(db.due(90000).length,0);
  await collect(db,1000000,async(url,h)=>{
    if (url.includes('a.example')) {assert.equal(h['If-None-Match'],'a');return {status:304,headers:{}};}
    return {status:200,url,headers:{},bytes:Buffer.from('<feed/>')};
  });
  assert.ok(db.sync(snap.cursor).rows.every(r=>r.type==='source' && !r.failed));
  await collect(db,2000000,async url=>({status:200,url,headers:{etag:'b'},bytes:Buffer.from('<bad>')}));
  assert.equal(db.due(3000000).find(r=>r.url.includes('a.example')).etag,'a');
});
// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('reject unrecognized and oversized media before returning bytes',async()=>{
  const source={image:()=> 'https://example.org/pic'};
  for(const bytes of [Buffer.from('not a png'),Buffer.alloc(2500000)]) await assert.rejects(media(source,{},async()=>({status:200,headers:{'content-type':'image/png'},bytes})));
});
