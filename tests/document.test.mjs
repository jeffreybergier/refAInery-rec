import test from 'node:test';
import assert from 'node:assert/strict';
import { feed, key } from '../source/feeds.mjs';
import { Library } from '../source/library.mjs';
import { media } from '../source/collector.mjs';

const source = 'https://example.invalid/feed';
const atom = value => feed(`<feed>${value}</feed>`, source);
const rss = value => feed(`<rss><channel><item><guid>one</guid><content:encoded><![CDATA[${value}]]></content:encoded><description>Fallback</description></item></channel></rss>`, source)[0];
const v1 = {format:'doc-v1'};
function library(t, items) {
  const db = new Library(':memory:');
  t.after(() => db.close());
  db.configure(`<opml><body><outline xmlUrl="${source}"/></body></opml>`);
  db.receive({id:key(source)}, items, {}, 1);
  return db;
}

// @relation(RF-SW-TEST-REC-DOC-001, RF-SW-TEST-DOC-002, scope=line, role=Test)
test('literal Atom text is neither Markdown nor an autolink, and XHTML resolves nearest explicit base', () => {
  const [literal, xhtml] = atom(`<entry xml:base="https://example.invalid/items/"><id>x</id><content>1. text&#13;&#10;&#10;https://example.invalid/a&#10;&#9; &amp;amp;</content></entry>
    <entry xml:base="https://example.invalid/items/"><id>y</id><link href="posts/page"/><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><a href="plain">Plain</a> <span xml:base="child/"><a href="a">A</a></span></div></content></entry>`);
  assert.equal(literal.body, '1\\. text  \n\nhttps\\:\\/\\/example\\.invalid\\/a  \n&#9;&#32;\\&amp;');
  assert.equal(literal.summary, '1. text https://example.invalid/a &amp;');
  assert.match(xhtml.body, /https:\/\/example.invalid\/items\/plain/);
  assert.match(xhtml.body, /https:\/\/example.invalid\/items\/child\/a/);
  const [plainRss]=feed('<rss><channel><item><description type="text/plain">*plain*&#10;next</description></item></channel></rss>',source);
  assert.equal(plainRss.body,'\\*plain\\*  \nnext');
});

// @relation(RF-SW-TEST-REC-DOC-001, RF-SW-TEST-DOC-004, scope=line, role=Test)
test('HTML preserves nested lists, data cells, hard breaks and exact fenced code', () => {
  const {body} = rss('<ol start=3><li>first<ul><li>nested</li></ul></li></ol><p>One<br>Two</p><table><tr><th>Item</th><th>Value</th></tr><tr><td>Tea</td><td>500</td></tr></table><pre>\t`a```b`\n    Keep  </pre>');
  assert.match(body,/^3\. first\n {3,}- nested/);
  assert.match(body,/One(?: {2}|\\)\nTwo/);
  assert.match(rss('<p>One<br><br>Two</p>').body,/One\\\n\\\nTwo/);
  assert.equal(rss('<p><br></p><hr>').kind,'summary');
  assert.match(body,/\| Tea +\| 500 +\|/);
  assert.match(body,/````\n\t`a```b`\n    Keep  \n````/);
});

// @relation(RF-SW-TEST-REC-DOC-002, RF-SW-TEST-DOC-005, scope=line, role=Test)
test('active subtrees and trackers cannot populate an image map, even on fallback', () => {
  const fallback = rss('<img width="1px" height="1" alt="pixel" src="https://example.invalid/track"/><form><p>gone</p><img src="bad"/></form>');
  assert.deepEqual([fallback.kind, fallback.body, fallback.images], ['summary','Fallback',{}]);
  const item = rss('<img src="cup" alt="Cup"><img src="cup" alt="Again"><img src="data:,foo" alt="Blocked"><a href="jav&#9;ascript:bad">Label</a><a href="https://user@example.invalid/secret">Secret</a>');
  assert.deepEqual(Object.values(item.images), ['https://example.invalid/cup']);
  assert.equal((item.body.match(/\(rec:/g) || []).length, 2);
  assert.match(item.body, /BlockedLabelSecret/);
  assert.doesNotMatch(item.body, /javascript|user@|data:/);
});

// @relation(RF-SW-TEST-REC-DOC-002, scope=line, role=Test)
test('changed body updates ref, not read state; media denies a wrong ref before lookup', async t => {
  const a = rss('<p>One</p><img src="cup">');
  const db = library(t, [a]);
  const old = db.item(a.id).ref, [asset] = Object.keys(a.images);
  db.read({operationId:'mark-read',id:a.id,read:true});
  db.receive({id:key(source)}, [rss('<p>Two</p><img src="cup">')], {}, 2);
  const current = db.item(a.id);
  assert.equal(current.read,true);
  assert.notEqual(current.ref,old);
  const noLookup = () => assert.fail('wrong ref attempted a proxy lookup');
  await assert.rejects(media(db,{...v1,id:a.id,ref:old,asset},noLookup),{status:404});
  await assert.rejects(media(db,{...v1,id:a.id,asset},noLookup),{status:400});
  await assert.rejects(media(db,{...v1,id:a.id,ref:current.ref,asset:'0'.repeat(64)},noLookup),{status:404});
  const other = {...a,id:key('other'),images:{}};
  db.receive({id:key(source)}, [other], {}, 3);
  await assert.rejects(media(db,{id:other.id,ref:current.ref,asset},noLookup),{status:404});
  await assert.rejects(media(db,{id:other.id,ref:db.item(other.id).ref,asset},noLookup),{status:404});
  const png = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a','hex').copy(png);
  png.write('IHDR',12); png.writeUInt32BE(8,16); png.writeUInt32BE(8,20);
  assert.deepEqual(await media(db,{id:a.id,ref:current.ref,asset},async url=>{
    assert.equal(url,'https://example.invalid/cup');
    return {status:200,headers:{'content-type':'image/png'},bytes:png};
  }),{mime:'image/png',data:png.toString('base64')});
  await assert.rejects(media(db,{id:a.id,ref:current.ref,asset},async ()=>{
    db.receive({id:key(source)},[rss('<p>Image withdrawn</p>')],{},4);
    return {status:200,headers:{'content-type':'image/png'},bytes:png};
  }),{status:404});
});

// @relation(RF-SW-TEST-DOC-007, scope=line, role=Test)
test('REC publishes scalar-aligned pages and validates doc-v1 selectors before serving', t => {
  const [item] = atom(`<entry><id>x</id><content>${'a'.repeat(65534)}日終</content></entry>`);
  const db = library(t,[item]);
  const row = db.sync('',v1).rows.find(x => x.id === item.id);
  assert.equal(row.document.profile,'rf-md-1');
  const refs = [row.ref];
  const {document:first} = db.bodies(refs,v1).bodies[0];
  assert.equal(first.nextOffset,65534);
  assert.equal(first.bytes,65540);
  assert.equal(first.revision,key('rf-md-1',item.body,[]));
  const {document:last} = db.bodies(refs,{...v1,revision:first.revision,offset:65534}).bodies[0];
  assert.equal(last.markdown,'日終');
  assert.equal(last.nextOffset,null);
  assert.throws(()=>db.sync('malformed',v1),{status:400});
  for (const args of [{offset:0},{revision:first.revision},{revision:first.revision,offset:65535},
    {revision:first.revision,offset:65540},{revision:first.revision,offset:'01'}, {extra:true}]) {
    assert.throws(()=>db.bodies(refs,{...v1,...args}),{status:400});
  }
  assert.throws(()=>db.bodies(refs,{...v1,revision:'0'.repeat(64),offset:0}),{status:409});
  assert.throws(()=>db.bodies(['0'.repeat(64)],v1),{status:404});
});

// @relation(RF-SW-TEST-REC-DOC-003, scope=line, role=Test)
test('an article over the cap does not turn into a supplied summary; link-only is explicit',t=>{
  const huge = rss('x'.repeat(2097153));
  const [link] = atom('<entry><link href="https://example.invalid/link"/></entry>');
  const db = library(t,[huge,link]);
  assert.equal(db.item(huge.id).kind,'full');
  assert.deepEqual(db.bodies([db.item(huge.id).ref,db.item(link.id).ref],v1).bodies.map(b=>b.document),[
    {profile:'rf-md-1',state:'oversized'}, {profile:'rf-md-1',state:'unavailable'}]);
  const deep=rss('<div>'.repeat(65)+'Visible'+'</div>'.repeat(65));
  const hugeSpan=rss('<table><tr><th colspan=99999999>Heading</th></tr><tr><td>x</td></tr></table>');
  assert.deepEqual([deep.state,hugeSpan.state],['oversized','oversized']);
});
