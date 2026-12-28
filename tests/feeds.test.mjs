import test from 'node:test';
import assert from 'node:assert/strict';
import { subscriptions, feed } from '../source/feeds.mjs';
const url = 'https://example.org/a/rss';
const leaf = `<outline text="Paper" xmlUrl="${url}"/>`;
const opml = body => `<opml><body>${body}</body></opml>`;
// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('nested OPML, distinct placements and fail-closed parsing', () => {
  const [s] = subscriptions(opml(`<outline text="日本"><outline title="News">${leaf}${leaf}</outline></outline>${leaf}`));
  assert.equal(s.url,url);
  assert.deepEqual(s.paths,[['日本','News'],[]]);
  assert.deepEqual(subscriptions(opml('')),[]);
  assert.equal(subscriptions(opml(`${leaf}<outline xmlUrl="${url}#other"/>`)).length,1);
  for (const bad of ['<opml/>',opml('<outline>'),`<!DOCTYPE opml>${opml('')}`,opml('<outline xmlUrl="file:fixture.xml"/>'),opml('<outline type="rss"/>')])
    assert.throws(() => subscriptions(bad));
});
// @relation(RF-SWT-REC-002, scope=line, role=Test)
test('RSS full text, safe references, summary fallback and stable identity', () => {
  const xml = `<rss><channel><item><title>News &amp; 日本</title><guid>1</guid><link>page</link>
  <description>short</description><content:encoded><![CDATA[<h2>Hello</h2><p>this is <b>bold</b></p><script>bad()</script><img src="/pic"><a href="javascript:bad()">safe</a><a href="/more">link</a>]]></content:encoded></item>
  <item><description>summary</description></item><item><link>/article</link></item></channel></rss>`;
  const [item, summary, link] = feed(xml,url);
  assert.equal(item.title,'News & 日本');
  assert.equal(item.url,'https://example.org/a/page');
  assert.match(item.body,/## Hello/); assert.match(item.body,/\*\*bold\*\*/);
  assert.doesNotMatch(item.body,/bad|script|short|\/pic/);
  assert.match(item.body,/https:\/\/example.org\/more/);
  assert.deepEqual(Object.values(item.images),['https://example.org/pic']);
  assert.equal(summary.kind,'summary'); assert.equal(link.kind,'link');
  assert.equal(feed(xml.replace('bold','new'),url)[0].id,item.id);
  assert.notEqual(feed(xml,url+'x')[0].id,item.id);
  assert.equal(feed(xml,url)[1].id,summary.id);
});
test('prefixed Atom with typed title, author and escaped inline markup',()=>{
  const [a]=feed(`<a:feed xmlns:a="http://www.w3.org/2005/Atom"><a:entry><a:id>x</a:id>
    <a:title type="html">&lt;b&gt;Morning&lt;/b&gt;</a:title><a:author><a:name>Alice</a:name><a:email>private@example.org</a:email></a:author>
    <a:content type="html">&lt;a href="page"&gt;Read [more]&lt;/a&gt;</a:content></a:entry></a:feed>`,url);
  assert.equal(a.title,'Morning'); assert.equal(a.author,'Alice');
  assert.match(a.body,/https:\/\/example.org\/a\/page/);
});
test('Atom XHTML, inherited bases, text escaping and malformed input', () => {
  const [a,b] = feed(`<feed xml:base="https://example.com/"><entry><id>X</id><link href="article"/><content type="xhtml"><div><p>日本 <em>text</em></p></div></content></entry><entry><summary>*plain*</summary></entry></feed>`,url);
  assert.equal(a.url,'https://example.com/article'); assert.match(a.body,/日本 \*text\*/);
  assert.equal(b.body,'\\*plain\\*');
  for (const xml of ['<html/>','<rss><channel>', '<!DOCTYPE feed><feed/>','<feed>'+ '<x>'.repeat(80)]) assert.throws(() => feed(xml,url));
});
