import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { key, subscriptions } from './feeds.mjs';

export function demand(ok,status=400) {
  if (!ok) throw Object.assign(new Error('REC request rejected'),{status});
}
const identifier = s => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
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
      for (const {body,images,...item} of items || []) {
        const prev=this.get(item.id), ref=key(item.id,body,images);
        this.db.prepare('INSERT OR IGNORE INTO bodies VALUES(?,?,?)').run(ref,body,JSON.stringify(images));
        this.put({type:'item',...item,ref,received:prev?.received ?? now,read:prev?.read ?? false});
      }
      this.put({...source,success:now,failed:false});
      this.db.prepare(`UPDATE sources SET due=?,failures=0,etag=?,modified=? WHERE id=?`).run(
        now+this.intervalMs,headers.etag ?? (items ? null : s.etag),headers['last-modified'] ?? (items ? null : s.modified),s.id);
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
  bodies(refs) {
    demand(Array.isArray(refs) && refs.length>0 && refs.length<=16 && refs.every(identifier));
    const bodies=[];
    let bytes=0;
    for (const ref of refs) {
      const row=this.db.prepare('SELECT ref,body FROM bodies WHERE ref=?').get(ref);
      demand(row,404);
      bytes+=Buffer.byteLength(JSON.stringify(row));
      if (bytes>1500000 && bodies.length) break;
      bodies.push(row);
    }
    return {bodies};
  }
  image(id,asset) {
    demand(identifier(asset));
    const {ref}=this.item(id);
    const url=JSON.parse(this.db.prepare('SELECT images FROM bodies WHERE ref=?').get(ref).images)[asset];
    demand(url,404);
    return url;
  }
  head() { return this.db.prepare('SELECT max(seq) AS seq FROM changes').get().seq; }
  // @relation(RF-SW-REC-006, scope=range_start, role=Implementation)
  // Snapshot pages select the latest version of each key at the same high-water
  // mark. Later edits cannot move a row across that boundary. Bodies live apart.
  sync(cursor='') {
    demand(typeof cursor==='string' && cursor.length<=128);
    const head=this.head();
    const match=/^([a-f0-9-]{36}):(\d{1,15})(?::(\d{1,15}))?$/.exec(cursor);
    const valid=match && match[1]===this.epoch && +match[2]<=+(match[3] || head) && +(match[3] || head)<=head;
    const snapshot=!valid || !!match[3], until=valid && match[3] ? +match[3] : head;
    let seq=valid ? +match[2] : 0;
    const query=snapshot ? `SELECT seq,data FROM changes c WHERE seq>? AND seq<=? AND NOT EXISTS
      (SELECT 1 FROM changes n WHERE n.id=c.id AND n.seq>c.seq AND n.seq<=?) ORDER BY seq LIMIT 100` :
      'SELECT seq,data FROM changes WHERE seq>? AND seq<=? ORDER BY seq LIMIT 100';
    const rows=[];
    let bytes=0;
    for (const row of this.db.prepare(query).iterate(seq,until,...(snapshot?[until]:[]))) {
      bytes+=Buffer.byteLength(row.data);
      if (bytes>512000 && rows.length) break;
      rows.push(JSON.parse(row.data)); seq=row.seq;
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
