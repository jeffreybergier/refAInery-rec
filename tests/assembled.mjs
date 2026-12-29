// Optional integration: sibling HELM/NOC checkouts, no real credentials or subscriptions.
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { listenForFloor } from '../../refAInery-noc/source/floor-hub.js';
import { listenForWebListeners } from '../../refAInery-noc/source/web.js';
import { createPatStore } from '../../refAInery-noc/source/pats.js';
import { syntheticHub } from '../../refAInery-helm/scripts/synthetic-hub.mjs';
import { Library } from '../source/library.mjs';
import { createMediaLibrary, migrate } from '../source/media-library.mjs';
import { subscriptions, feed } from '../source/feeds.mjs';
const root=resolve(import.meta.dirname,'..');
const credential=()=>randomBytes(32).toString('hex');
export async function assembled(tlsDir,{mediaFixture=false,podcastFixture=false}={}) {
  const dir=await mkdtemp(join(tmpdir(),'rec-assembled-'));
  const cfg=join(dir,'config','rec'), state=join(dir,'state','rec');
  // Keep OPML order different from the flat, case-insensitive feed order.
  const xml=`<opml><body>
    <outline text="Science"><outline text="Weekend Journal" xmlUrl="https://news.invalid/feed"/></outline>
    <outline text="evening wire" xmlUrl="https://news.invalid/empty"/>
  </body></opml>`;
  const [source,newsOnly]=subscriptions(xml);
  const podcastOpml=`<opml><body><outline text="Weekend Journal" xmlUrl="${source.url}"/></body></opml>`;
  const newsAudio=podcastFixture ? feed(`<rss><channel><item><guid>news-audio</guid><title>News enclosure</title>
    <enclosure url="http://127.0.0.1/news.wav" type="audio/wav" length="124"/></item></channel></rss>`,newsOnly.url)[0] : null;
  const enclosure=podcastFixture ? '<enclosure url="https://news.invalid/episode.mp3" type="audio/x-mp3" length="1234"/>' : '';
  const items=feed(`<rss><channel><item><guid>1</guid><title>Morning in Kyoto</title><link>https://news.invalid/story</link>${enclosure}
    <pubDate>2026-12-26T08:00:00Z</pubDate><content:encoded><![CDATA[<h2>First light</h2><p>京都の朝</p><p>Read <b>offline</b> on both devices.</p><blockquote>Shared reading state.</blockquote><ul><li>Morning walk</li><li>Breakfast</li></ul>]]></content:encoded></item>
    <item><guid>2</guid><title>Evening edition</title><pubDate>2026-12-25T11:00:00Z</pubDate><description>Short preview</description></item></channel></rss>`,source.url);
  const key=credential(),pat='rfn_'+credential();
  const pats=createPatStore(()=>[pat]); await pats.refresh();
  await Promise.all([cfg,state].map(d=>mkdir(d,{recursive:true,mode:0o700})));
  await writeFile(join(cfg,'module.key'),key,{mode:0o600});
  await writeFile(join(cfg,'subscriptions.opml'),xml,{mode:0o600});
  if (podcastFixture) await writeFile(join(cfg,'podcasts.opml'),podcastOpml,{mode:0o600});
  const database=join(state,'library.sqlite');
  await writeFile(database,'',{mode:0o600,flag:'wx'});
  const db=new Library(database);
  try {
    db.configure(xml);
    if (podcastFixture) db.configure(podcastOpml,'podcast');
    else db.receive(source,[],{},Date.now()); // News fixture articles arrive after an empty baseline.
    db.receive(source,items,{},Date.now());
    if (newsAudio) {
      db.receive(newsOnly,[],{},Date.now());
      db.receive(newsOnly,[newsAudio],{},Date.now());
    }
    db.db.exec('UPDATE sources SET due=8000000000000000');
    if (mediaFixture) {
      const videoId='a'.repeat(64), completedRoot=join(state,'media','completed'), workRoot=join(state,'media','work');
      const job=join(workRoot,'b'.repeat(64)), file=join(job,'result.mp4');
      await Promise.all([completedRoot,job].map(d=>mkdir(d,{recursive:true,mode:0o700})));
      await writeFile(file,'abcd',{mode:0o600}); // Wire fixture, not a playback fixture.
      const ctx=db.mediaContext(); db.migrateMedia('library',migrate);
      const library=createMediaLibrary(ctx,{completedRoot,workRoot});
      ctx.atomic(()=>ctx.project('video',videoId,{id:videoId,title:'Fixture',channel:null,durationMs:1,
        artworkId:null,publishedAt:null,availability:'private'}));
      await library.publish({videoId,file,durationMs:1,commitJob(){}});
    }
  } finally { db.close(); }
  const hub=await listenForFloor({port:0,key:credential(),modules:{rec:key}});
  const child=spawn(process.execPath,['source/main.mjs'],{cwd:root,env:{
    REFAINERY_CONFIG_DIR:relative(root,join(dir,'config')),
    REFAINERY_STATE_DIR:relative(root,join(dir,'state')),
    REFAINERY_NOC_MODULE_PORT:String(hub.port)
  },stdio:'ignore'});
  let app,peers;
  const close=async()=>{
    await app?.close(); pats.close(); peers?.close();
    if (child.exitCode===null && child.kill()) await once(child,'exit');
    await hub.close(); await rm(dir,{recursive:true,force:true});
  };
  try {
    for (let i=0;!(await hub.callModule('rec','rec.sync',{})).result;i++) {
      if (i>=80) throw Error('REC did not register'); await delay(50);
    }
    peers=await syntheticHub({noc:resolve(root,'../refAInery-noc'),directory:dir,browser:true});
    const tls=tlsDir ? {key:await readFile(join(tlsDir,'key.pem')),cert:await readFile(join(tlsDir,'cert.pem'))} : undefined;
    app=await listenForWebListeners({pats,port:0,localPort:0,tls,hub:{...peers.hub,onRecDisconnect:hub.onRecDisconnect,
      callModule:(role,...args)=>
      role==='rec' ? hub.callModule(role,...args) : peers.hub.callModule(role,...args)}});
    const local=`http://127.0.0.1:${app.local.port}`,remote=`${tls?'https':'http'}://127.0.0.1:${app.web.port}`;
    if (tlsDir) await writeFile(join(tlsDir,'noc.profile'),`${remote}\n${pat}\n`,{mode:0o600,flag:'wx'});
    return {hub,local,remote,pat,close,id:items[0].id,newsAudioId:newsAudio?.id};
  } catch (error) { await close(); throw error; }
}
