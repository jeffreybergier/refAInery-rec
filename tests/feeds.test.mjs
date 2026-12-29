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
// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('choose the first usable audio enclosure per episode and keep representation identity scoped', () => {
  const wrap=entries=>`<rss xmlns:p="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel>
    <image><url>/cover.png</url></image>${entries}</channel></rss>`;
  const enclosures=`<enclosure type="video/mp4" url="/video.mp4"/><enclosure type="audio/mpeg" url="file:///hidden"/>
    <enclosure type="audio/mpeg" url="https://user:password@example.org/bad"/>
    <enclosure type="AUDIO/X-MP3; codecs=mp3" url="episode.mp3#trailing" length="9001"/>
    <enclosure type="audio/ogg" url="/later.ogg"/>`;
  const xml=wrap(`<item><guid>ep-1</guid><title>Episode</title>${enclosures}<p:duration>1:02:03.125</p:duration>
    <p:season>2</p:season><p:episode>13</p:episode><p:image href="/episode.png"/><description>notes</description></item>
    <item><guid>ep-2</guid><title>Missing audio</title><enclosure type="video/mpeg" url="/show.mpeg"/></item>`);
  const [a,b]=feed(xml,url);
  assert.equal(a.audioUrl,'https://example.org/a/episode.mp3');
  assert.equal(a.audioMime,'audio/mpeg'); assert.equal(a.audioBytes,9001);
  assert.match(a.audioRef,/^[a-f0-9]{64}$/);
  assert.equal(a.durationMs,3723125); assert.equal(a.season,2); assert.equal(a.episode,13);
  assert.equal(a.artworkUrl,'https://example.org/episode.png');
  assert.equal(b.artworkUrl,'https://example.org/cover.png'); assert.equal(b.audioRef,'');
  assert.notEqual(a.artwork,b.artwork);
  const [corrected]=feed(xml.replace('9001','9002'),url);
  assert.equal(corrected.id,a.id); assert.notEqual(corrected.audioRef,a.audioRef);
  assert.equal(feed(xml.replace('>notes<','>better notes<'),url)[0].audioRef,a.audioRef);
  assert.equal(feed(xml.replace('<title>Episode</title>','<link>episode.mp3#page</link>'),url)[0].url,'');
  assert.notEqual(feed(xml,url+'?other')[0].audioRef,a.audioRef);
});

// @relation(RF-SWT-REC-POD-001, scope=line, role=Test)
test('Atom audio respects rel, XML base, and supported MIME; invalid numeric metadata is absent', () => {
  const [item]=feed(`<a:feed xmlns:a="http://www.w3.org/2005/Atom" xmlns:p="http://www.itunes.com/dtds/podcast-1.0.dtd">
    <a:logo>/show.png</a:logo><a:entry xml:base="/audio/"><a:id>x</a:id>
    <a:link href="/article"/><a:link rel="enclosure" type="application/pdf" href="/file.pdf"/>
    <a:link rel="enclosure" type="audio/mp4" href="episode.m4a" length="9007199254740992"/>
    <p:duration>1:70</p:duration><p:season>-1</p:season><p:episode>1.5</p:episode>
    <a:summary>Show notes</a:summary></a:entry></a:feed>`,url);
  assert.equal(item.url,'https://example.org/article');
  assert.equal(item.audioUrl,'https://example.org/audio/episode.m4a');
  assert.equal(item.audioMime,'audio/mp4'); assert.equal(item.audioBytes,0);
  assert.equal(item.durationMs,0); assert.equal(item.season,0); assert.equal(item.episode,0);
  assert.equal(item.artworkUrl,'https://example.org/show.png'); assert.equal(item.body,'Show notes');
});

test('Atom XHTML, inherited bases, text escaping and malformed input', () => {
  const [a,b] = feed(`<feed xml:base="https://example.com/"><entry><id>X</id><link href="article"/><content type="xhtml"><div><p>日本 <em>text</em></p></div></content></entry><entry><summary>*plain*</summary></entry></feed>`,url);
  assert.equal(a.url,'https://example.com/article'); assert.match(a.body,/日本 \*text\*/);
  assert.equal(b.body,'\\*plain\\*');
  for (const xml of ['<html/>','<rss><channel>', '<!DOCTYPE feed><feed/>','<feed>'+ '<x>'.repeat(80)]) assert.throws(() => feed(xml,url));
});
