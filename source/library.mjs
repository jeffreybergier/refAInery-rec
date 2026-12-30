import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { collectionProjection, configure, migrateSubscriptions, scopeSources } from './library-subscriptions.mjs';
import { episodeProjection, PodcastState } from './library-podcasts.mjs';

import { profile } from './document-text.mts';
import { batch, continuation, demand, identifier, jsonBytes, legacyPage, maxResponseBytes, page,
  publication, selector, unavailable } from './document-wire.mjs';
export { demand } from './document-wire.mjs';
const operation = s => typeof s==='string' && /^[a-zA-Z0-9_-]{8,128}$/.test(s);
const projection = row=>episodeProjection(collectionProjection(row));
// Normal due limits, retries and backoff still apply, including on re-add.
function refreshFeedValidators(db) {
  db.exec(`UPDATE sources SET etag=NULL, modified=NULL,
    due=CASE WHEN failures=0 THEN 0 ELSE due END WHERE etag IS NOT NULL OR modified IS NOT NULL;`);
}

// The stable numeric order doubles as the catalog's keyset sort order. The
// unlisted kinds are joined into visible rows at the snapshot high-water mark.
export const mediaKinds=Object.freeze({
  'youtube-sync':0, job:1, history:2, playlist:3, video:4, entry:5,
  representation:6, viewing:7, 'history-generation':8,
});
const mediaFields={
  'youtube-sync':'state retryPending lastAttemptAt lastSuccessAt lastFailure nextEligibleAt',
  job:'id videoId representationId state transferredBytes totalBytes etaMs failure updatedAt',
  history:'id videoId startedAt completedAt',
  playlist:'id kind title artworkId entryCount',
  video:'id title channel durationMs artworkId publishedAt availability',
  entry:'id playlistId ordinal videoId title availability',
  representation:'id videoId profile revision mime bytes durationMs completedAt',
  viewing:'videoId version viewed completed bookmarkMs',
  'history-generation':'generation',
};
function mediaRecord(kind,value) {
  if (value===null) return null;
  return Object.fromEntries(mediaFields[kind].split(' ').map(field=>{
    let v=value[field];
    if ((field==='failure' || field==='lastFailure') && v!==null) v={code:v.code,retryAt:v.retryAt};
    if (typeof v==='string' && (field==='title' || field==='channel')) {
      const bytes=Buffer.from(v.replace(/[\u0000-\u001f\u007f]/gu,' '));
      let end=Math.min(bytes.length,1024);
      while ((bytes[end]&0xc0)===0x80) end--;
      v=bytes.subarray(0,end).toString('utf8');
    }
    return [field,v];
  }));
}

export class Library {
  constructor(file,now=Date.now) {
    this.now=now;
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS identity(epoch TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS schedule(singleton INTEGER PRIMARY KEY CHECK(singleton=1),minutes INTEGER NOT NULL);
      INSERT OR IGNORE INTO schedule VALUES(1,15);
      CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY,url TEXT,active INTEGER,due INTEGER,
        etag TEXT,modified TEXT,failures INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY,id TEXT,data TEXT);
      CREATE INDEX IF NOT EXISTS versions ON changes(id,seq DESC);
      CREATE TABLE IF NOT EXISTS current(id TEXT PRIMARY KEY,seq INTEGER);
      CREATE TABLE IF NOT EXISTS bodies(ref TEXT PRIMARY KEY,body TEXT,images TEXT);
      CREATE TABLE IF NOT EXISTS receipts(op TEXT PRIMARY KEY,payload TEXT,result TEXT);`);
    // @relation(RF-SW-REC-DOC-003, scope=range_start, role=Implementation)
    this.atomic(()=>{
      this.db.exec(`CREATE TABLE IF NOT EXISTS document_bodies(ref TEXT PRIMARY KEY,descriptor TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS document_upgrades(profile TEXT PRIMARY KEY);`);
      if (this.db.prepare('INSERT OR IGNORE INTO document_upgrades VALUES(?)').run(profile).changes) {
        refreshFeedValidators(this.db);
      }
    });
    // @relation(RF-SW-REC-DOC-003, scope=range_end)
    this.intervalMs=this.db.prepare('SELECT minutes FROM schedule').get().minutes*60000;
    this.atomic(()=>{
      this.epoch=this.db.prepare('SELECT epoch FROM identity').get()?.epoch;
      if (!this.epoch) {
        this.epoch=randomUUID();
        this.db.prepare('INSERT INTO identity VALUES(?)').run(this.epoch);
      }
      const legacy=migrateSubscriptions(this);
      this.podcasts=new PodcastState(this);
      if (this.db.prepare('PRAGMA user_version').get().user_version===0) {
        // A 304 cannot populate enclosure metadata for a feed last parsed by
        // legacy REC. Refresh once, also for DBs already on the Podcasts schema,
        // without creating pending memberships or changing read state.
        refreshFeedValidators(this.db);
        this.db.exec('PRAGMA user_version=1');
      }
      // Publish corrected bookmarks through normal deltas for existing clients.
      // No rescan of the network or changes to historical cursor snapshots.
      if (legacy || this.db.prepare('PRAGMA user_version').get().user_version<2) {
        let after='';
        const items=this.db.prepare(`SELECT current.id,data FROM current JOIN changes USING(seq)
          WHERE current.id>? AND json_extract(data,'$.type')='item'
          AND (${legacy ? '1' : "json_extract(data,'$.positionMs')>0"}) ORDER BY current.id LIMIT 256`);
        for (let page; (page=items.all(after)).length; after=page.at(-1).id) {
          for (const {data} of page) this.put(JSON.parse(data));
        }
        this.db.exec('PRAGMA user_version=2');
      }
    });
  }
  close() { this.db.close(); }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    const durations=this.mediaDurations=new Set();
    let result;
    try { result=fn(); this.db.exec('COMMIT'); }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
    finally { this.mediaDurations=null; }
    if (this.mediaDurationObserver && durations.size) this.mediaDurationObserver(durations);
    return result;
  }
  // @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-026, scope=range_start, role=Implementation)
  mediaContext(now=Date.now) {
    const {db}=this;
    db.exec(`CREATE TABLE IF NOT EXISTS media_schema(owner TEXT PRIMARY KEY,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS media_changes(seq INTEGER PRIMARY KEY,kind INTEGER NOT NULL,id TEXT NOT NULL,
        group_id TEXT NOT NULL,ordinal INTEGER NOT NULL,data TEXT);
      CREATE INDEX IF NOT EXISTS media_versions ON media_changes(kind,id,seq DESC);
      CREATE INDEX IF NOT EXISTS media_order ON media_changes(kind,group_id,ordinal,id,seq);
      CREATE TABLE IF NOT EXISTS media_current(kind INTEGER,id TEXT,seq INTEGER,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS media_receipts(op TEXT PRIMARY KEY,payload TEXT NOT NULL,result TEXT NOT NULL);`);
    const current=db.prepare('SELECT data FROM media_current JOIN media_changes USING(seq) WHERE media_current.kind=? AND media_current.id=?');
    const insert=db.prepare('INSERT INTO media_changes(kind,id,group_id,ordinal,data) VALUES(?,?,?,?,?)');
    const point=db.prepare('INSERT OR REPLACE INTO media_current VALUES(?,?,?)');
    const project=(kind,id,value)=>{
      demand(this.mediaDurations && Object.hasOwn(mediaKinds,kind));
      const tag=mediaKinds[kind];
      const before=current.get(tag,id)?.data ?? null;
      const row=mediaRecord(kind,value), data=row===null ? null : JSON.stringify(row);
      if (before===data) return;
      const previous=before===null ? null : JSON.parse(before);
      const order=row ?? previous;
      const group=kind==='entry' ? order.playlistId : kind==='representation' ? order.videoId : id;
      const {lastInsertRowid}=insert.run(tag,id,group,order.ordinal ?? 0,data);
      point.run(tag,id,lastInsertRowid);
      if (kind==='representation' || (kind==='video' && row?.durationMs!==previous?.durationMs)) {
        this.mediaDurations.add(kind==='video' ? id : order.videoId);
      }
    };
    return {db,atomic:fn=>this.atomic(fn),now,project};
  }
  migrateMedia(owner,migrate) {
    this.atomic(()=>{
      const version=this.db.prepare('SELECT version FROM media_schema WHERE owner=?').get(owner)?.version ?? 0;
      migrate(this.db,version);
      this.db.prepare('INSERT OR REPLACE INTO media_schema VALUES(?,1)').run(owner);
    });
  }
  observeMediaDurations(reconcile) {
    const pending=new Set();
    const flush=()=>{
      for (const id of pending) {
        try { reconcile(id); pending.delete(id); }
        catch { console.error('REC: media duration reconciliation failed.'); }
      }
    };
    this.mediaDurationObserver=ids=>{
      for (const id of ids) pending.add(id);
      flush();
    };
    const query=this.db.prepare(`SELECT id FROM media_current WHERE kind=? AND id>? ORDER BY id LIMIT 64`);
    let after='', batch;
    do {
      batch=query.all(mediaKinds.viewing,after).map(row=>row.id);
      this.mediaDurationObserver(batch);
      after=batch.at(-1);
    } while (batch.length===64);
    return {flush,ready:()=>pending.size===0};
  }
  // @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-026, scope=range_end)
  get(id) {
    const row=this.db.prepare('SELECT data FROM current JOIN changes USING(seq) WHERE current.id=?').get(id);
    return row && JSON.parse(row.data);
  }
  put(row,assets) {
    row=projection(row);
    const data=JSON.stringify(row);
    if (data===JSON.stringify(this.get(row.id))) return;
    if (row.type==='item') this.podcasts.track(row,assets);
    const {lastInsertRowid}=this.db.prepare('INSERT INTO changes(id,data) VALUES(?,?)').run(row.id,data);
    this.db.prepare('INSERT OR REPLACE INTO current VALUES(?,?)').run(row.id,lastInsertRowid);
  }
  configure(input,collection='news') { return configure(this,input,collection); }
  // @relation(RF-SW-REC-003, scope=range_start, role=Implementation)
  schedule(input) {
    const settings=JSON.parse(input);
    const minutes=settings?.refreshIntervalMinutes;
    demand(Number.isInteger(minutes) && minutes>=1 && minutes<=1440 && Object.keys(settings).length===1);
    const ms=minutes*60000;
    if (ms===this.intervalMs) return;
    this.atomic(()=>{
      this.db.prepare('UPDATE schedule SET minutes=? WHERE singleton=1').run(minutes);
      // Only rebase successful polls. New feeds are still due immediately and
      // an interval edit must not defeat Retry-After or the failure backoff.
      this.db.prepare(`UPDATE sources SET due=(SELECT json_extract(data,'$.success') FROM current
        JOIN changes USING(seq) WHERE current.id=sources.id)+? WHERE active=1 AND failures=0 AND due>0`).run(ms);
    });
    this.intervalMs=ms;
  }
  due(now) {
    return this.db.prepare('SELECT * FROM sources WHERE active=1 AND due<=? ORDER BY due,id LIMIT 16').all(now);
  }
  receive(s,items,headers,now) {
    this.atomic(()=>{
      const source=this.get(s.id);
      if (!source?.active) return;
      // @relation(RF-SW-REC-013, scope=range_start, role=Implementation)
      // A successful canonical snapshot (also a validated 304) covers all
      // additions still pending at commit, across both OPML files.
      const baseline=!!this.db.prepare('SELECT 1 FROM pending_memberships WHERE source=?').get(s.id);
      const automatic=!baseline && source.podcastActive;
      const readNow=baseline ? this.now() : 0;
      // @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
      // @relation(RF-SW-REC-DOC-003, scope=range_start, role=Implementation)
      for (const {body,images,profile:inputProfile,state,audioUrl='',artworkUrl='',...item} of items || []) {
        demand(inputProfile===profile,503);
        const prev=this.get(item.id);
        let ref;
        if (state==='unavailable' && prev && this.db.prepare("SELECT 1 FROM bodies WHERE ref=? AND body<>''").get(prev.ref)) {
          // The feed no longer supplies usable material. Keep the old copy
          // and its preview without upgrading a legacy ref to current.
          ref=prev.ref;
          item.kind=prev.kind;
          item.summary=prev.summary;
        } else {
          const doc=publication(item.id,body,images,state);
          ref=doc.ref;
          this.db.prepare('INSERT OR IGNORE INTO bodies VALUES(?,?,?)').run(ref,doc.body,doc.images);
          this.db.prepare('INSERT OR IGNORE INTO document_bodies VALUES(?,?)').run(ref,JSON.stringify(doc.descriptor));
        }
        const row=episodeProjection({...prev,type:'item',...item,ref,durationMs:item.durationMs || prev?.durationMs || 0,
          received:prev?.received ?? now,read:prev?.read ?? false,
          eligible:automatic && !prev?.read && !!item.audioRef});
        this.put(baseline ? this.podcasts.readState(row,true,readNow,true) : row,{audioUrl,artworkUrl});
      }
      // @relation(RF-SW-REC-DOC-003, scope=range_end)
      // @relation(RF-SW-REC-DOC-002, scope=range_end)
      if (baseline) {
        this.podcasts.markSourceRead(s.id,readNow,true); // Includes rotated-out items and 304 responses.
        this.db.prepare('DELETE FROM pending_memberships WHERE source=?').run(s.id);
      }
      this.put({...source,success:now,failed:false});
      // @relation(RF-SW-REC-013, scope=range_end)
      this.db.prepare(`UPDATE sources SET due=?,failures=0,etag=?,modified=? WHERE id=?`).run(
        now+this.intervalMs,headers.etag ?? (items ? null : s.etag ?? null),
        headers['last-modified'] ?? (items ? null : s.modified ?? null),s.id);
    });
  }
  fail(s,now,retry=0) {
    this.atomic(()=>{
      const source=this.get(s.id);
      if (!source?.active) return;
      const wait=Math.min(86400000,Math.max(retry,60000*2**Math.min(9,s.failures)));
      this.db.prepare('UPDATE sources SET due=?,failures=failures+1 WHERE id=?').run(now+wait,s.id);
      this.put({...source,failed:true});
    });
  }
  // @relation(RF-SW-REC-003, scope=range_end)
  item(id) {
    demand(identifier(id));
    const item=this.get(id);
    demand(item?.type==='item',404);
    return item;
  }
  // @relation(RF-SW-DOC-007, scope=range_start, role=Implementation)
  bodies(refs,params={}) {
    const v1=selector(params,['refs','format','revision','offset']);
    demand(Array.isArray(refs) && refs.length>0 && refs.length<=16 && [...refs].every(identifier));
    if (v1) {
      const request=continuation(params.revision,params.offset,refs.length);
      const get=this.db.prepare('SELECT body,descriptor FROM bodies JOIN document_bodies USING(ref) WHERE ref=?');
      return batch(refs.map(ref=>{
        const row=get.get(ref);
        demand(row,404);
        const descriptor=JSON.parse(row.descriptor);
        return {ref,descriptor,document:page(row.body,descriptor,request)};
      }));
    }
    demand(params.revision===undefined && params.offset===undefined);
    const bodies=[];
    let bytes=0;
    for (const ref of refs) {
      const row=this.db.prepare('SELECT ref,body FROM bodies WHERE ref=?').get(ref);
      demand(row,404);
      row.body=legacyPage(row.body);
      bytes+=jsonBytes(row);
      if (bytes>1500000 && bodies.length) break;
      bodies.push(row);
    }
    return {bodies};
  }
  // @relation(RF-SW-DOC-007, scope=range_end)
  // @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
  image(id,asset,params={}) {
    const v1=selector(params,['id','asset','format','ref']);
    demand(identifier(asset) && (!v1 && params.ref===undefined || identifier(params.ref)));
    const {ref,artwork}=this.item(id);
    // Artwork has a distinct item-scoped key. It is not a document asset,
    // and does not relax the document selector's revision and manifest checks.
    if (!v1 && params.ref===undefined && asset===artwork) {
      const url=this.podcasts.artwork(id);
      demand(url,404);
      return url;
    }
    if (params.ref!==undefined) {
      demand(params.ref===ref,404);
      const row=this.db.prepare('SELECT descriptor FROM document_bodies WHERE ref=?').get(ref);
      demand(row && JSON.parse(row.descriptor).assets?.includes(asset),404);
    }
    const row=this.db.prepare('SELECT images FROM bodies WHERE ref=?').get(ref);
    const url=row && JSON.parse(row.images)[asset];
    demand(url,404);
    return url;
  }
  // @relation(RF-SW-REC-DOC-002, scope=range_end)
  head() { return this.db.prepare('SELECT max(seq) AS seq FROM changes').get().seq; }
  cursor() { return `${this.epoch}:${this.head()}`; }
  podcast(p) { return this.podcasts.mutate(p); }
  podcastAudio(id) { return this.podcasts.audioFor(id); }
  podcastCandidates() { return this.podcasts.candidates(); }
  // @relation(RF-SW-REC-006, scope=range_start, role=Implementation)
  // Snapshot pages select the latest version of each key at the same high-water
  // mark. Later edits cannot move a row across that boundary. Bodies live apart.
  sync(cursor='',params={}) {
    const v1=selector(params,['cursor','format']);
    demand(typeof cursor==='string' && cursor.length<=128);
    if (v1 && cursor) demand(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}:\d{1,15}(?::\d{1,15})?$/.test(cursor));
    const head=this.head();
    const match=/^([a-f0-9-]{36}):(\d{1,15})(?::(\d{1,15}))?$/.exec(cursor);
    const valid=match && match[1]===this.epoch && +match[2]<=+(match[3] || head) && +(match[3] || head)<=head;
    const snapshot=!valid || !!match[3], until=valid && match[3] ? +match[3] : head;
    let seq=valid ? +match[2] : 0;
    const query=snapshot ? `SELECT seq,data FROM changes c WHERE seq>? AND seq<=? AND NOT EXISTS
      (SELECT 1 FROM changes n WHERE n.id=c.id AND n.seq>c.seq AND n.seq<=?) ORDER BY seq LIMIT 100` :
      'SELECT seq,data FROM changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT 100';
    const rows=[];
    let bytes=0, projected=0;
    const descriptor=v1 && this.db.prepare('SELECT descriptor FROM document_bodies WHERE ref=?');
    for (const row of this.db.prepare(query).iterate(seq,until,...(snapshot?[until]:[]))) {
      bytes+=Buffer.byteLength(row.data);
      if (bytes>512000 && rows.length) break;
      const value=projection(JSON.parse(row.data));
      if (v1) {
        if (value.type==='item') {
          const doc=descriptor.get(value.ref);
          value.document=doc ? JSON.parse(doc.descriptor) : unavailable;
        }
        projected+=jsonBytes(value)+1;
        // Allow room for the unchanged sync wrapper and longest cursor.
        if (projected>maxResponseBytes-512) { demand(rows.length,503); break; }
      }
      rows.push(value); seq=row.seq;
    }
    const more=seq<until;
    return {snapshot,reset:!!cursor && !valid,more,rows,cursor:`${this.epoch}:${seq}`+(snapshot && more ? `:${until}` : '')};
  }
  // @relation(RF-SW-REC-006, scope=range_end)
  // @relation(RF-SW-REC-005, scope=range_start, role=Implementation)
  receipt(op) {
    demand(operation(op));
    const row=this.db.prepare('SELECT result FROM receipts WHERE op=?').get(op);
    demand(row,404);
    return JSON.parse(row.result);
  }
  mutate(operationId,intent,apply) {
    demand(operation(operationId));
    const payload=JSON.stringify(intent);
    return this.atomic(()=>{
      const old=this.db.prepare('SELECT * FROM receipts WHERE op=?').get(operationId);
      if (old) { demand(old.payload===payload,409); return JSON.parse(old.result); }
      const result=apply();
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(operationId,payload,JSON.stringify(result));
      return result;
    });
  }
  read(p) {
    const {operationId,id,scope,cursor,read}=p;
    const bulk=scope!==undefined;
    demand(typeof read==='boolean' && (bulk ?
      (identifier(scope) || ['news-all','podcast-all','podcast-progress'].includes(scope)) &&
        typeof cursor==='string' && cursor.length<=128 && id===undefined :
      identifier(id) && cursor===undefined));
    demand(Object.keys(p).length===(bulk?4:3));
    return this.mutate(operationId,{operationId,id,scope,cursor,read},()=>{
      const now=this.now();
      if (bulk) {
        demand(cursor===this.cursor(),409);
        const ids=scopeSources(this,scope);
        demand(ids.length,404);
        for (const source of ids) this.podcasts.markSourceRead(source,now,false,read,scope==='podcast-progress');
      } else this.put(this.podcasts.readState(this.item(id),read,now));
      return {operationId,id:id ?? scope,read,accepted:true,cursor:this.cursor()};
    });
  }
  // @relation(RF-SW-REC-005, scope=range_end)
}
