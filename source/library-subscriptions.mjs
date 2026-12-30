import { key, subscriptions } from './feeds.mjs';
import { demand } from './document-wire.mjs';

// @relation(RF-SW-REC-002, RF-SW-REC-011, RF-SW-REC-013, scope=range_start, role=Implementation)
const collections={
  news:{status:'newsStatus',active:'newsActive',known:'newsKnown',title:'title',folders:'folders'},
  podcast:{status:'podcastStatus',active:'podcastActive',known:'podcastKnown',title:'podcastTitle',folders:'podcastFolders'},
};
const sourceDefaults={title:'',folders:[],podcastTitle:'',podcastFolders:[],podcastKnown:false,podcastActive:false,success:0,failed:false};
const configDefaults={type:'config',id:'config',status:'setup',newsStatus:'setup',podcastStatus:'setup',queueVersion:0};

export function collectionProjection(row) {
  if (row.type==='config' && row.newsStatus===undefined) return {...configDefaults,...row,newsStatus:row.status};
  if (row.type==='source' && row.newsKnown===undefined) return {...sourceDefaults,newsActive:row.active,newsKnown:true,...row};
  return row;
}

function folders(paths,collection) {
  const rows=new Map();
  // Keep old News navigation IDs; identical podcast paths are separate scopes.
  const idFor=path=>key(collection==='news' ? 'folder' : 'podcast-folder',path);
  for (const path of paths) for (let i=0;i<path.length;i++) {
    const id=idFor(path.slice(0,i+1));
    rows.set(id,{id,title:path[i],parent:i ? idFor(path.slice(0,i)) : ''});
  }
  return [...rows.values()];
}

export function migrateSubscriptions(lib) {
  const {db}=lib;
  db.exec(`CREATE TABLE IF NOT EXISTS collection_config(name TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pending_memberships(source TEXT,collection TEXT,PRIMARY KEY(source,collection));`);
  const config=lib.get('config');
  if (config?.newsStatus!==undefined) return false;
  if (config) {
    const versions=db.prepare("SELECT 1 FROM changes WHERE id='config' AND json_extract(data,'$.status')='configured' LIMIT 1");
    if (versions.get() || db.prepare('SELECT 1 FROM sources LIMIT 1').get()) db.exec("INSERT INTO collection_config VALUES('news')");
    for (const {id} of db.prepare('SELECT id FROM sources').all()) lib.put(collectionProjection(lib.get(id)));
  }
  lib.put(config ? collectionProjection(config) : configDefaults);
  return !!config;
}

export function configure(lib,input,collection) {
  demand(Object.hasOwn(collections,collection));
  const {db}=lib, fields=collections[collection];
  let list;
  if (input!==undefined) {
    try { list=subscriptions(input); } catch { /* Retain both the last good placements and pending work. */ }
  }
  lib.atomic(()=>{
    const config=lib.get('config');
    if (list) {
      const removed=new Map(activeSources(lib).filter(row=>row[fields.active]).map(row=>[row.id,row]));
      const activate=db.prepare('INSERT OR IGNORE INTO sources(id,url,active,due) VALUES(?,?,1,0)');
      const schedule=db.prepare('UPDATE sources SET active=1,due=CASE WHEN failures=0 THEN 0 ELSE due END WHERE id=?');
      const pending=db.prepare('INSERT INTO pending_memberships VALUES(?,?)');
      for (const s of list) {
        removed.delete(s.id);
        const prev=lib.get(s.id);
        if (!prev?.[fields.active]) {
          activate.run(s.id,s.url);
          schedule.run(s.id);
          pending.run(s.id,collection);
          if (prev && collection==='podcast') lib.podcasts.resetLifetime(s.id);
        }
        lib.put({type:'source',id:s.id,...sourceDefaults,newsActive:false,newsKnown:false,...prev,active:true,
          [fields.active]:true,[fields.known]:true,[fields.title]:s.title,[fields.folders]:folders(s.paths,collection)});
      }
      for (const [id,prev] of removed) {
        const row={...prev,[fields.active]:false,[fields.folders]:[]};
        row.active=row.newsActive || row.podcastActive;
        db.prepare('UPDATE sources SET active=? WHERE id=?').run(+row.active,id);
        db.prepare('DELETE FROM pending_memberships WHERE source=? AND collection=?').run(id,collection);
        lib.put(row);
        if (collection==='podcast') lib.podcasts.resetLifetime(id);
      }
      db.prepare('INSERT OR IGNORE INTO collection_config VALUES(?)').run(collection);
      config[fields.status]='configured';
    } else {
      const known=db.prepare('SELECT 1 FROM collection_config WHERE name=?').get(collection);
      config[fields.status]=input===undefined && !known ? 'setup' : 'invalid';
    }
    const statuses=[config.newsStatus,config.podcastStatus];
    config.status=statuses.includes('invalid') ? 'invalid' : statuses.includes('configured') ? 'configured' : 'setup';
    lib.put(config);
  });
  return !!list;
}

function activeSources(lib) {
  return lib.db.prepare('SELECT data FROM sources JOIN current USING(id) JOIN changes USING(seq) WHERE active=1').all()
    .map(({data})=>JSON.parse(data));
}
export function scopeSources(lib,scope) {
  return activeSources(lib).filter(s=>{
    if (scope==='news-all') return s.newsActive;
    if (scope==='podcast-all' || scope==='podcast-progress') return s.podcastActive;
    return s.id===scope || s.folders.some(f=>f.id===scope) || s.podcastFolders.some(f=>f.id===scope);
  }).map(s=>s.id);
}
// @relation(RF-SW-REC-002, RF-SW-REC-011, RF-SW-REC-013, scope=range_end)
