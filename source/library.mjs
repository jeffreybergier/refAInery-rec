import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { key, subscriptions } from './feeds.mjs';

import { profile } from './document-text.mts';
import { batch, continuation, demand, identifier, jsonBytes, legacyPage, maxResponseBytes, page,
  publication, selector, unavailable } from './document-wire.mjs';
export { demand } from './document-wire.mjs';
const operation = s => typeof s==='string' && /^[a-zA-Z0-9_-]{8,128}$/.test(s);
function folders(paths) {
  const rows = new Map();
  for (const path of paths) for (let i=0;i<path.length;i++) {
    const id=key('folder',path.slice(0,i+1));
    rows.set(id,{id,title:path[i],parent:i ? key('folder',path.slice(0,i)) : ''});
  }
  return [...rows.values()];
}

export class Library {
  constructor(file) {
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
        // One unconditional refresh per old validator set. Normal due limits,
        // retries, and backoff still apply, including to disabled sources.
        this.db.exec(`UPDATE sources SET etag=NULL, modified=NULL,
          due=CASE WHEN failures=0 THEN 0 ELSE due END WHERE etag IS NOT NULL OR modified IS NOT NULL;`);
      }
    });
    // @relation(RF-SW-REC-DOC-003, scope=range_end)
    this.intervalMs=this.db.prepare('SELECT minutes FROM schedule').get().minutes*60000;
    this.epoch=this.db.prepare('SELECT epoch FROM identity').get()?.epoch;
    if (!this.epoch) {
      this.epoch=randomUUID();
      this.db.prepare('INSERT INTO identity VALUES(?)').run(this.epoch);
      this.put({type:'config',id:'config',status:'setup'});
    }
  }
  close() { this.db.close(); }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  get(id) {
    const row=this.db.prepare('SELECT data FROM current JOIN changes USING(seq) WHERE current.id=?').get(id);
    return row && JSON.parse(row.data);
  }
  put(row) {
    const data=JSON.stringify(row);
    if (data===JSON.stringify(this.get(row.id))) return;
    const {lastInsertRowid}=this.db.prepare('INSERT INTO changes(id,data) VALUES(?,?)').run(row.id,data);
    this.db.prepare('INSERT OR REPLACE INTO current VALUES(?,?)').run(row.id,lastInsertRowid);
  }
  configure(input) {
    let list;
    try { list=subscriptions(input); } catch {
      if (input!==undefined || this.get('config').status!=='setup') this.put({type:'config',id:'config',status:'invalid'});
      return false;
    }
    this.atomic(()=>{
      const removed=new Set(this.db.prepare('SELECT id FROM sources WHERE active=1').all().map(r=>r.id));
      for (const s of list) {
        removed.delete(s.id);
        const prev=this.get(s.id);
        this.db.prepare(`INSERT INTO sources(id,url,active,due) VALUES(?,?,1,0)
          ON CONFLICT(id) DO UPDATE SET active=1,due=0 WHERE active=0`).run(s.id,s.url);
        this.put({type:'source',id:s.id,title:s.title,active:true,folders:folders(s.paths),
          success:prev?.success || 0,failed:prev?.failed || false});
      }
      for (const id of removed) {
        this.db.prepare('UPDATE sources SET active=0 WHERE id=?').run(id);
        this.put({...this.get(id),active:false,folders:[]});
      }
      this.put({type:'config',id:'config',status:'configured'});
    });
    return true;
  }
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
      // @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
      // @relation(RF-SW-REC-DOC-003, scope=range_start, role=Implementation)
      for (const {body,images,profile:inputProfile,state,...item} of items || []) {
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
        this.put({type:'item',...item,ref,received:prev?.received ?? now,read:prev?.read ?? false});
      }
      // @relation(RF-SW-REC-DOC-003, scope=range_end)
      // @relation(RF-SW-REC-DOC-002, scope=range_end)
      this.put({...source,success:now,failed:false});
      this.db.prepare(`UPDATE sources SET due=?,failures=0,etag=?,modified=? WHERE id=?`).run(
        now+this.intervalMs,headers.etag ?? (items ? null : s.etag ?? null),
        headers['last-modified'] ?? (items ? null : s.modified ?? null),s.id);
    });
  }
  fail(s,now,retry=0) {
    this.atomic(()=>{
      const wait=Math.min(86400000,Math.max(retry,60000*2**Math.min(9,s.failures)));
      this.db.prepare('UPDATE sources SET due=?,failures=failures+1 WHERE id=?').run(now+wait,s.id);
      this.put({...this.get(s.id),failed:true});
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
    const {ref}=this.item(id);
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
      const value=JSON.parse(row.data);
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
  read(p) {
    const {operationId,id,scope,cursor,read}=p;
    const bulk=scope!==undefined;
    demand(operation(operationId) && typeof read==='boolean' && (bulk ?
      identifier(scope) && typeof cursor==='string' && cursor.length<=128 && read && id===undefined :
      identifier(id) && cursor===undefined));
    demand(Object.keys(p).length===(bulk?4:3));
    const payload=JSON.stringify({operationId,id,scope,cursor,read});
    return this.atomic(()=>{
      const old=this.db.prepare('SELECT * FROM receipts WHERE op=?').get(operationId);
      if (old) { demand(old.payload===payload,409); return JSON.parse(old.result); }
      if (bulk) {
        demand(cursor===`${this.epoch}:${this.head()}`,409);
        const ids=this.db.prepare('SELECT id FROM sources WHERE active=1').all().map(r=>r.id)
          .filter(s=>s===scope || this.get(s).folders.some(f=>f.id===scope));
        demand(ids.length,404);
        const changes=this.db.prepare(`SELECT data FROM current JOIN changes USING(seq)
          WHERE json_extract(data,'$.source') IN (SELECT value FROM json_each(?)) AND json_extract(data,'$.read')=0`).all(JSON.stringify(ids));
        for (const {data} of changes) this.put({...JSON.parse(data),read});
      } else this.put({...this.item(id),read});
      const result={operationId,id:id ?? scope,read,accepted:true,cursor:`${this.epoch}:${this.head()}`};
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(operationId,payload,JSON.stringify(result));
      return result;
    });
  }
  // @relation(RF-SW-REC-005, scope=range_end)
}
