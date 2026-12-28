// Run explicitly with the sibling SPEC checkout; fixture data is not vendored.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Library} from '../source/library.mjs';
import {feed,key,subscriptions} from '../source/feeds.mjs';
import {collect} from '../source/collector.mjs';
import {page,publishDescription} from '../source/document-wire.mjs';

const fixture = name => JSON.parse(readFileSync(new URL(`../../refAInery-spec/fixtures/document-read/${name}.json`,import.meta.url)));
const sources=fixture('sources'), wire=fixture('wire'), transfer=fixture('transfer');
const url='https://example.invalid/feed';
const opml=`<opml><body><outline text="Synthetic" xmlUrl="${url}"/></body></opml>`;
const [source]=subscriptions(opml);
const v1={format:'doc-v1'};
const htmlFeed = html => `<rss><channel><item><guid>one</guid><content:encoded><![CDATA[${html}]]></content:encoded></item></channel></rss>`;
const getDoc = (db,ref,options={}) => db.bodies([ref],{...v1,...options}).bodies[0].document;
const inMemory = t => { const db=new Library(':memory:'); t.after(()=>db.close()); db.configure(opml); return db; };

// @relation(RF-SW-TEST-REC-DOC-001, scope=line, role=Test)
test('SPEC sources: exact literal and declared RSS/Atom alternatives', t=>{
  const db=inMemory(t);
  const raw=sources.literal.input.replaceAll('&','&amp;');
  const [item]=feed(`<feed><entry><id>fixture</id><content>${raw}</content></entry></feed>`,url);
  db.receive(source,[item],{},1);
  assert.deepEqual(getDoc(db,db.item(item.id).ref),sources.literal.exactDocument);
  const [rss]=feed(sources.rec.rss.input,url);
  assert.equal(rss.title,'*Literal title*');
  assert.equal(rss.kind,sources.rec.rss.expect.kind);
  assert.ok(rss.body.includes(sources.rec.rss.expect.link));
  assert.deepEqual(Object.values(rss.images),[sources.rec.rss.expect.assetSource]);
  const atom=feed(sources.rec.atom.input,url);
  assert.deepEqual(atom.map(a=>a.kind),sources.rec.atom.expect.kinds);
  assert.match(atom[2].body,new RegExp(sources.rec.atom.expect.xhtmlHref));
});

// @relation(RF-SW-TEST-REC-DOC-004, scope=line, role=Test)
test('supplied media descriptions project offline as literal bodies, not metadata or actions', t=>{
  const fetch = t.mock.method(globalThis,'fetch',()=>assert.fail('description projection must not fetch media'));
  const open=({body,descriptor}, request={offset:0})=>page(body,descriptor,request);
  const expected=['00\\:00 Opening  \n\n\\*not emphasis\\*  \n日本語','A series  \n1\\. Literal line'];
  for (const [i,{type,title,description}] of sources.rec.catalog.entries()) {
    const id=key(type,title);
    const first=open(publishDescription(id,description));
    assert.equal(first.markdown,expected[i]);
    assert.deepEqual(first.assets,[]);
    assert.ok(!first.markdown.includes(title));
    assert.deepEqual(open(publishDescription(id,description),{revision:first.revision,offset:0}),first);
    assert.throws(()=>open(publishDescription(id,description+'!'),{revision:first.revision,offset:0}),{status:409});
  }
  const id=key('provider');
  assert.deepEqual(open(publishDescription(id,sources.literal.input)),sources.literal.exactDocument);
  assert.deepEqual(open(publishDescription(id,undefined)),{profile:'rf-md-1',state:'unavailable'});
  assert.deepEqual(open(publishDescription(id,'')),wire.documents.empty);
  assert.deepEqual(open(publishDescription(id,'*'.repeat(1_048_577))),{profile:'rf-md-1',state:'oversized'});
  assert.equal(fetch.mock.callCount(),0);
});

// @relation(RF-SW-TEST-REC-DOC-001, scope=line, role=Test)
test('SPEC HTML: flatten layout, label complex data cells and retain literal code',()=>{
  const {newsletter,complexTable,malformed}=sources.html;
  const [item]=feed(htmlFeed(newsletter.input),url);
  let offset=0;
  for (const value of newsletter.expect.orderedText) {
    const index=item.body.indexOf(value,offset);
    assert.ok(index>=offset,`missing/out of order: ${value}`);
    offset=index+value.length;
  }
  assert.ok(item.body.includes('````\n'+newsletter.expect.preformatted+'\n````'));
  assert.equal(item.body.split('\n').filter(l=>/^\| -/.test(l)).length,1);
  assert.deepEqual(item.images,{});
  const [table]=feed(htmlFeed(complexTable.input),url);
  for (const [parent,child,value] of complexTable.expect.headerPaths)
    assert.ok(table.body.includes(`${parent} / ${child}: ${value}`),table.body);
  assert.match(feed(htmlFeed(malformed.input),url)[0].body,/Malformed & valid\\\nNext \*\*bold\*\*/);
});

// @relation(RF-SW-TEST-REC-DOC-002, scope=line, role=Test)
test('hostile feed: only the scheduled feed is loaded, external Atom src is never followed',async t=>{
  const db=inMemory(t), requests=[];
  const {inert}=sources.html;
  const load=async (target,headers)=>{
    requests.push({target,headers});
    return {url,status:200,headers:{},bytes:Buffer.from(`<feed><entry><id>bad</id><content type="html"><![CDATA[${inert.input}
      <base href="https://wrong.invalid/"><svg><a href="https://wrong.invalid/svg">SVG</a></svg>
      <img src="/pixel" style="width:1px" alt="tracking"><p>![forged](rec:${'a'.repeat(64)})</p>]]></content></entry>
      <entry><id>src</id><content src="https://wrong.invalid/article"/><summary>Offline summary</summary></entry></feed>`)};
  };
  await collect(db,1,load);
  assert.deepEqual(requests,[{target:url,headers:{}}]);
  const rows=db.sync('',v1).rows.filter(r=>r.type==='item');
  const item=rows.find(r=>r.kind==='full');
  const {assets,markdown}=getDoc(db,item.ref);
  assert.equal(assets.length,1);
  assert.match(markdown,/Visible file labelMIME part/);
  assert.match(markdown,/\\\[forged\]/);
  assert.doesNotMatch(markdown,/!\[forged\]\(rec:/);
  assert.doesNotMatch(markdown,/NOT VISIBLE|hidden|file:\/\/|wrong\.invalid|tracking|SVG/);
  assert.equal(getDoc(db,rows.find(r=>r.kind==='summary').ref).markdown,'Offline summary');
});

// @relation(RF-SW-TEST-REC-DOC-003, RF-SW-TEST-DOC-008, scope=line, role=Test)
test('warm v0 SQLite upgrade retains read placement, receipt and cursor; refreshes old validators once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rec-doc-upgrade-'));
  const file=join(dir,'library.sqlite');
  let db=new Library(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true});});
  const oldBody='Only **body**', id=key(url,['fallback','','',oldBody]);
  db.configure(opml);
  db.schedule('{"refreshIntervalMinutes":5}');
  const oldRef=key(id,oldBody,{});
  db.db.prepare('INSERT INTO bodies VALUES(?,?,?)').run(oldRef,oldBody,'{}');
  db.db.prepare('UPDATE sources SET due=301000,etag=?,modified=? WHERE id=?').run('"v0"','older',source.id);
  db.put({type:'item',id,source:source.id,title:'(Untitled)',url:'',kind:'summary',author:'',published:0,
    summary:'Only body',ref:oldRef,received:1,read:false});
  const args={id,read:true,operationId:'legacy-operation'};
  const receipt=db.read(args), warm=db.item(id);
  const cursor=db.sync().cursor;
  db.db.exec('DROP TABLE document_bodies; DROP TABLE document_upgrades');
  db.close(); db=new Library(file);
  assert.equal(db.sync().cursor,cursor);
  assert.deepEqual(db.sync(cursor,v1).rows,[]);
  assert.equal(db.intervalMs,300000);
  assert.deepEqual(db.item(id),warm);
  assert.deepEqual(db.receipt(args.operationId),receipt);
  assert.equal(db.sync('',v1).rows.find(r=>r.id===id).document.state,'unavailable');
  assert.throws(()=>getDoc(db,warm.ref),{status:404});
  assert.equal(db.bodies([warm.ref]).bodies[0].body,oldBody);
  const dataset=sources.rec.legacyNoId;
  await collect(db,2,async (target,headers)=>{
    assert.equal(target,url); assert.deepEqual(headers,{});
    // The publisher has already rotated out the old item.
    return {url,status:200,headers:{etag:'"v1"'},bytes:Buffer.from('<rss><channel/></rss>')};
  });
  assert.deepEqual(db.item(id),warm);
  db.close(); db=new Library(file);
  assert.deepEqual(db.due(3),[]);
  assert.equal(db.due(300002)[0].etag,'"v1"');
  const refresh=async(target,headers)=>{
    assert.equal(target,url); assert.deepEqual(headers,{'If-None-Match':'"v1"'});
    return {url,status:200,headers:{etag:'"v1"'},bytes:Buffer.from(dataset.input)};
  };
  await collect(db,300002,refresh);
  const updated=db.item(id);
  assert.notEqual(updated.ref,warm.ref);
  assert.equal(updated.received,warm.received);
  assert.equal(updated.read,dataset.expect.preserveRead);
  assert.equal(db.sync('',v1).rows.filter(r=>r.type==='item').length,dataset.expect.upgradeItemCount);
  assert.ok(db.sync('',v1).rows.find(r=>r.id===source.id).active);
  const latest=getDoc(db,updated.ref);
  await collect(db,600002,refresh);
  assert.deepEqual(db.item(id),updated);
  assert.deepEqual(getDoc(db,updated.ref),latest);
  assert.deepEqual(db.read(args),receipt);
});

// @relation(RF-SW-TEST-REC-DOC-003, scope=line, role=Test)
test('a changed rendering of untitled code still matches the old fallback ID',t=>{
  const db=inMemory(t);
  const oldBody='```\nconst ticks = "ˋˋˋ";\n```';
  const id=key(url,['fallback','','',oldBody]);
  const ref=key(id,oldBody,{});
  db.db.prepare('INSERT INTO bodies VALUES(?,?,?)').run(ref,oldBody,'{}');
  db.put({id,type:'item',source:source.id,ref,received:1,read:true});
  const fresh=feed('<rss><channel><item><description><![CDATA[<pre>const ticks = "```";</pre>]]></description></item></channel></rss>',url);
  db.receive(source,fresh,{},2);
  const row=db.item(id);
  assert.notEqual(row.ref,ref);
  assert.equal(row.read,true);
  assert.equal(row.received,1);
  assert.equal(getDoc(db,row.ref).markdown,'````\nconst ticks = "```";\n````');
  db.receive(source,fresh,{},3);
  assert.equal(db.item(id).ref,row.ref);
  assert.equal(db.sync().rows.filter(r=>r.type==='item').length,1);
});

const recipe = r => (r.prefix || '')+(r.repeatAscii ? r.repeatAscii.unit.repeat(r.repeatAscii.count) : '')+
  (r.separator || '')+(r.tail || '').repeat(r.repeatTail ?? 1);
const exactBody = (id,body,images={})=>({id,source:source.id,kind:'full',title:'Fixture',url:'',author:'',published:0,
  summary:'Fixture',body,images,profile:'rf-md-1',state:'ready'});

// @relation(RF-SW-TEST-REC-DOC-003, scope=line, role=Test)
test('SPEC transfer and wire: canonical bytes, exact limits and immutable, repeatable pages',t=>{
  const db=inMemory(t);
  const [split,exact,over]=transfer.recipes;
  for (const r of [split,exact,over]) {
    const id=key(r.id), body=recipe(r);
    db.receive(source,[exactBody(id,body)],{},1);
    const {ref}=db.item(id), first=getDoc(db,ref);
    if (r===over) { assert.equal(first.state,r.expect.state); continue; }
    assert.equal(first.bytes,Buffer.byteLength(body));
    if (r===split) {
      assert.equal(first.nextOffset,r.expect.firstNextOffset);
      const second=getDoc(db,ref,{revision:first.revision,offset:first.nextOffset});
      assert.equal(second.markdown[0],r.expect.firstCharacterOfSecondPage);
      assert.throws(()=>getDoc(db,ref,{revision:first.revision,offset:r.expect.badOffset}),{status:r.expect.badOffsetStatus});
      const third=getDoc(db,ref,{revision:first.revision,offset:second.nextOffset});
      assert.notEqual(third.offset,first.nextOffset,'out-of-order page cannot masquerade as the next offset');
      assert.deepEqual(getDoc(db,ref),first,'replay has exactly the same offset and bytes');
      db.receive(source,[exactBody(id,body+'!')],{},2);
      assert.throws(()=>getDoc(db,db.item(id).ref,{revision:first.revision,offset:first.nextOffset}),{status:409});
    }
    let page=first, count=1, assembled=page.markdown;
    while (page.nextOffset!==null) {
      const offset=page.nextOffset;
      page=getDoc(db,ref,{revision:first.revision,offset});
      assert.equal(page.offset,offset);
      assert.ok(Buffer.byteLength(page.markdown)<=transfer.pageLimit);
      assembled+=page.markdown; count++;
    }
    assert.equal(assembled,body);
    if (r===exact) assert.equal(count,r.expect.pageCount);
  }
  const rec=wire.exchanges.rec.result.bodies[0].document;
  const id=key('tea');
  db.receive(source,[exactBody(id,rec.markdown,{[rec.assets[0]]:'https://example.invalid/cup'})],{},3);
  assert.deepEqual(getDoc(db,db.item(id).ref),rec);
  const empty=key('empty');
  db.receive(source,[exactBody(empty,'')],{},3);
  assert.deepEqual(getDoc(db,db.item(empty).ref),wire.documents.empty);
});

// @relation(RF-SW-TEST-REC-DOC-003, scope=line, role=Test)
test('hostile serialized byte expansion demotes to descriptors, never drops batch entries',t=>{
  const db=inMemory(t);
  const payload='\u0001'.repeat(transfer.pageLimit), items=Array.from({length:16},(_,i)=>exactBody(key('control',i),payload));
  db.receive(source,items,{},1);
  const refs=items.map(item=>db.item(item.id).ref);
  const result=db.bodies(refs,v1);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<=transfer.maxResponseJsonBytes);
  assert.deepEqual(result.bodies.map(b=>b.ref),refs);
  assert.ok(result.bodies.some(b=>b.document.markdown===payload));
  assert.ok(result.bodies.some(b=>!Object.hasOwn(b.document,'markdown')));
  const {ref,document}=result.bodies.at(-1);
  assert.deepEqual(getDoc(db,ref,{revision:document.revision,offset:0}),{...document,offset:0,nextOffset:null,markdown:payload});
});
