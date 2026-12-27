import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from './peer.mjs';
import { collect, media } from './collector.mjs';
import { Library, demand } from './library.mjs';

// @relation(RF-SW-REC-001, scope=range_start, role=Implementation)
const env=process.env;
const config=join(env.REFAINERY_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(),'.config'),'refainery'),'rec');
const state=join(env.REFAINERY_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(),'.local','state'),'refainery'),'rec');
const port=Number(env.REFAINERY_NOC_MODULE_PORT || 8001);
const stop=new AbortController();
process.umask(0o077);
for (const event of ['SIGINT','SIGTERM']) process.once(event,()=>stop.abort());
const sleep=ms=>delay(ms,undefined,{signal:stop.signal}).catch(()=>{});
async function file(name,secret=false) {
  const f=await open(join(config,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=await f.stat();
    demand(s.isFile() && s.uid===process.getuid() && s.size<=(secret?128:name==='settings.json'?4096:4194304) && !(s.mode & (secret?0o077:0o022)));
    return new TextDecoder('utf8',{fatal:true}).decode(await f.readFile());
  } finally { await f.close(); }
}
async function run() {
  demand(Number.isInteger(port) && port>0 && port<65536);
  await mkdir(state,{recursive:true,mode:0o700});
  for (const dir of [config,state]) {
    const s=await lstat(dir);
    demand(s.isDirectory() && s.uid===process.getuid() && !(s.mode & 0o077));
  }
  const key=(await file('module.key',true)).trim();
  demand(/^[0-9a-f]{64}$/.test(key));
  const db=new Library(join(state,'library.sqlite'));
  let previous=null, previousSettings, loading=false;
  async function reload() {
    if (loading) return;
    loading=true;
    try {
      const optional=name=>file(name).catch(e=>e.code==='ENOENT'?undefined:'');
      const [settings,input]=await Promise.all([optional('settings.json'),optional('subscriptions.opml')]);
      if (settings!==previousSettings) {
        if (settings!==undefined) {
          try { db.schedule(settings); } catch {
            console.error('Invalid rec/settings.json; retaining the last collection interval.');
          }
        }
        previousSettings=settings;
      }
      if (previous!==input) { db.configure(input); previous=input; }
    } finally { loading=false; }
  }
  await reload();
  process.on('SIGHUP',()=>void reload());
  function dispatch(method,p) {
    switch (method) {
      case 'rec.sync': return db.sync(p.cursor);
      case 'rec.bodies': return db.bodies(p.refs);
      case 'rec.item': return db.item(p.id);
      case 'rec.media': return media(db,p);
      case 'rec.read': return db.read(p);
      case 'rec.receipt': return db.receipt(p.operationId);
      default: demand(false,404);
    }
  }
  await Promise.all([(async()=>{
    while (!stop.signal.aborted) {
      await connect(port,key,dispatch,stop.signal);
      await sleep(1000);
    }
  })(),(async()=>{
    while (!stop.signal.aborted) {
      await reload();
      await collect(db);
      await sleep(5000);
    }
  })()]);
  db.close();
}
// @relation(RF-SW-REC-001, scope=range_end)
try { await run(); } catch {
  stop.abort();
  console.error('REC unavailable: check private config, key and state directory.');
  process.exitCode=1;
}
