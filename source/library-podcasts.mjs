import { demand, identifier } from './document-wire.mjs';
import { bookmarkEligible } from './viewing-history.mjs';

const day=24*60*60*1000;
const itemDefaults={audioRef:'',audioMime:'',audioBytes:0,durationMs:0,artwork:'',season:0,episode:0,
  readAt:0,expiresAt:0,eligible:false,positionMs:0,listenedAt:0,completedAt:0,queueIndex:0};
export function episodeProjection(row) {
  if (row.type!=='item') return row;
  const item={...itemDefaults,...row};
  // Also reconcile later duration corrections, without fabricating a listen.
  if (!bookmarkEligible(item.positionMs,item.durationMs)) item.positionMs=0;
  return item;
}
const natural=n=>Number.isSafeInteger(n) && n>=0;
const queueActions=new Set(['enqueue','remove','move']);

export class PodcastState {
  constructor(lib) {
    const {db}=this.lib=lib;
    // Only this index stores enclosure/artwork URLs. The change log, snapshots,
    // bodies and receipt payloads never use them as audio/asset sources.
    db.exec(`CREATE TABLE IF NOT EXISTS library_items(id TEXT PRIMARY KEY,source TEXT NOT NULL,
      read INTEGER NOT NULL,eligible INTEGER NOT NULL,audio_url TEXT NOT NULL,artwork_url TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS library_items_source ON library_items(source);
      CREATE INDEX IF NOT EXISTS library_items_unread ON library_items(source,id) WHERE read=0;
      CREATE INDEX IF NOT EXISTS library_items_eligible ON library_items(source,id) WHERE eligible=1;
      CREATE TABLE IF NOT EXISTS podcast_purged(id TEXT PRIMARY KEY,ref TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS podcast_lifetimes(source TEXT PRIMARY KEY,generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS podcast_queue(id TEXT PRIMARY KEY,ordinal INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS podcast_queue_order ON podcast_queue(ordinal);`);
    this.index=db.prepare(`INSERT INTO library_items VALUES(?,?,?,?,coalesce(?,''),coalesce(?,''))
      ON CONFLICT(id) DO UPDATE SET read=excluded.read,eligible=excluded.eligible,
      audio_url=coalesce(?,audio_url),artwork_url=coalesce(?,artwork_url)`);
    this.byRead=[0,1].map(flag=>db.prepare(`SELECT data FROM library_items JOIN current USING(id) JOIN changes USING(seq)
      WHERE library_items.source=? AND library_items.read=${flag}`));
    this.retention=db.prepare(`SELECT data FROM library_items JOIN current USING(id) JOIN changes USING(seq)
      WHERE library_items.source=? AND (library_items.eligible=1 OR json_extract(data,'$.expiresAt')>0)`);
    this.advanceLifetime=db.prepare(`INSERT INTO podcast_lifetimes VALUES(?,1)
      ON CONFLICT(source) DO UPDATE SET generation=generation+1`);
    this.purged=db.prepare('SELECT 1 FROM podcast_purged WHERE id=? AND ref=?');
    this.generation=db.prepare('SELECT generation FROM podcast_lifetimes WHERE source=?');
    this.pending=db.prepare('SELECT 1 FROM pending_memberships WHERE source=? AND collection=?');
    this.audioById=db.prepare(`SELECT data,audio_url FROM library_items JOIN current USING(id) JOIN changes USING(seq)
      WHERE library_items.id=? AND audio_url<>''`);
    this.auto=db.prepare(`SELECT data,audio_url FROM library_items JOIN current USING(id) JOIN changes USING(seq)
      WHERE library_items.eligible=1`);
    this.art=db.prepare('SELECT artwork_url FROM library_items WHERE id=?');
  }
  track(row,{audioUrl=null,artworkUrl=null}={}) {
    this.index.run(row.id,row.source,+!!row.read,+row.eligible,audioUrl,artworkUrl,audioUrl,artworkUrl);
  }
  artwork(id) { return this.art.get(id)?.artwork_url; }

  // @relation(RF-SW-REC-013, RF-SW-REC-POD-002, scope=range_start, role=Implementation)
  canAcquire(source) {
    return !!this.lib.get(source)?.podcastActive && !this.pending.get(source,'podcast');
  }
  readState(item,read,now,baseline=false) {
    if (item.read===read) return item;
    const active=!baseline && this.canAcquire(item.source);
    return {...item,read,readAt:read ? now : 0,expiresAt:read && active ? now+day : 0,
      eligible:!read && !!item.audioRef && active};
  }
  markSourceRead(source,now,baseline=false,read=true,progressOnly=false) {
    for (const {data} of this.byRead[read?0:1].all(source)) {
      const item=JSON.parse(data);
      if (!progressOnly || bookmarkEligible(item.positionMs,item.durationMs))
        this.lib.put(this.readState(item,read,now,baseline));
    }
  }
  resetLifetime(source) {
    // Placement changes fence cached bytes and deadlines, even if the
    // enclosure ref is unchanged or an older REC wrote the previous deadline.
    this.advanceLifetime.run(source);
    for (const {data} of this.retention.all(source)) this.lib.put({...JSON.parse(data),eligible:false,expiresAt:0});
  }
  suppress({id,ref}) {
    this.lib.db.prepare('INSERT OR REPLACE INTO podcast_purged VALUES(?,?)').run(id,ref);
  }
  audio(row) {
    const item=JSON.parse(row.data), source=this.lib.get(item.source);
    // Detecting an enclosure does not grant publisher access. History retains
    // explicit replay authorization after the last Podcasts placement is removed.
    if (!source?.podcastKnown) return null;
    return {id:item.id,ref:item.audioRef,url:row.audio_url,mime:item.audioMime,bytes:item.audioBytes,
      ...(this.purged.get(item.id,item.audioRef) && {suppressed:true}),
      eligible:item.eligible,expiresAt:item.expiresAt,active:source.podcastActive,
      generation:this.generation.get(item.source)?.generation ?? 0};
  }
  audioFor(id) {
    const row=identifier(id) && this.audioById.get(id);
    return row ? this.audio(row) : null;
  }
  *candidates() {
    for (const row of this.auto.iterate()) {
      const record=this.audio(row);
      if (record?.active) yield record;
    }
  }
  // @relation(RF-SW-REC-013, RF-SW-REC-POD-002, scope=range_end)

  // @relation(RF-SW-REC-POD-004, scope=range_start, role=Implementation)
  mutate(p) {
    demand(p && typeof p==='object' && !Array.isArray(p));
    const {operationId,id,action,positionMs,durationMs,queueVersion,beforeId}=p;
    const queued=queueActions.has(action);
    const measured=Object.hasOwn(p,'durationMs');
    if (measured) demand(action==='checkpoint' && natural(durationMs) && durationMs>0 && positionMs<=durationMs);
    const fields=['operationId','id','action',...(action==='checkpoint' ? measured ? ['positionMs','durationMs'] : ['positionMs'] : queued ?
      ['queueVersion',...(action==='move' ? ['beforeId'] : [])] : [])];
    demand(identifier(id) && Object.keys(p).length===fields.length && fields.every(key=>Object.hasOwn(p,key)) &&
      (queued ? natural(queueVersion) && (action!=='move' || beforeId==='' || identifier(beforeId)) :
        action==='complete' || (action==='checkpoint' && natural(positionMs))));
    const lib=this.lib;
    return lib.mutate(operationId,{operationId,id,action,positionMs,durationMs,queueVersion,beforeId},()=>{
      const item=lib.item(id), config=lib.get('config');
      demand(lib.get(item.source)?.podcastKnown,404);
      let orderChanged;
      if (queued) {
        demand(config.queueVersion===queueVersion,409);
        orderChanged=this.editQueue(id,action,beforeId,item.queueIndex);
      } else {
        const now=lib.now();
        // Never let a client override a known feed duration to force a bookmark.
        if (action==='checkpoint') lib.put({...item,durationMs:item.durationMs || durationMs || 0,positionMs,listenedAt:now});
        else {
          orderChanged=this.editQueue(id,'remove','',item.queueIndex,false);
          lib.put({...this.readState(item,true,now),positionMs:0,listenedAt:now,completedAt:now,queueIndex:0});
        }
      }
      if (orderChanged) { config.queueVersion++; lib.put(config); }
      return {accepted:true,id,operationId,action,cursor:lib.cursor(),queueVersion:config.queueVersion};
    });
  }
  editQueue(id,action,beforeId,index,publishRemoved=true) {
    if ((action==='remove' && !index) || (action==='enqueue' && index)) return;
    if (action==='move') {
      demand(index,409);
      if (beforeId===id) return;
    }
    const {db}=this.lib;
    const prior=db.prepare('SELECT id FROM podcast_queue ORDER BY ordinal').all().map(row=>row.id);
    const next=prior.filter(entry=>entry!==id);
    if (action!=='remove') {
      const target=beforeId ? next.indexOf(beforeId) : next.length;
      demand(target>=0,409);
      next.splice(target,0,id);
    }
    if (prior.length===next.length && prior.every((entry,i)=>entry===next[i])) return;
    if (action==='remove') {
      db.prepare('DELETE FROM podcast_queue WHERE id=?').run(id);
      if (publishRemoved) this.lib.put({...this.lib.item(id),queueIndex:0});
    }
    const set=db.prepare('INSERT OR REPLACE INTO podcast_queue VALUES(?,?)');
    for (const [i,entry] of next.entries()) if (prior[i]!==entry) {
      set.run(entry,i+1);
      this.lib.put({...this.lib.item(entry),queueIndex:i+1});
    }
    return true;
  }
  // @relation(RF-SW-REC-POD-004, scope=range_end)
}
