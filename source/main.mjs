import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { checkoutPath } from './paths.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from './peer.mjs';
import { collect, media } from './collector.mjs';
import { Library, demand } from './library.mjs';

// @relation(RF-SW-REC-001, scope=range_start, role=Implementation)
const env=process.env;
const port=Number(env.REFAINERY_NOC_MODULE_PORT || 8001);
const stop=new AbortController();
process.umask(0o077);
for (const event of ['SIGINT','SIGTERM']) process.once(event,()=>stop.abort());
const sleep=ms=>delay(ms,undefined,{signal:stop.signal}).catch(()=>{});
async function file(config,name,secret=false) {
  const f=await open(join(config,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=await f.stat();
    demand(s.isFile() && s.uid===process.getuid() && s.size<=(secret?128:name==='settings.json'?4096:4194304) && !(s.mode & (secret?0o077:0o022)));
    return new TextDecoder('utf8',{fatal:true}).decode(await f.readFile());
  } finally { await f.close(); }
}
async function run() {
  demand(Number.isInteger(port) && port>0 && port<65536);
  const config=join(checkoutPath(env.REFAINERY_CONFIG_DIR),'rec');
  const state=join(checkoutPath(env.REFAINERY_STATE_DIR),'rec');
  await mkdir(state,{recursive:true,mode:0o700});
  for (const dir of [config,state]) {
    const s=await lstat(dir);
    demand(s.isDirectory() && s.uid===process.getuid() && !(s.mode & 0o077));
  }
  const key=(await file(config,'module.key',true)).trim();
  demand(/^[0-9a-f]{64}$/.test(key));
  const db=new Library(join(state,'library.sqlite'));
  let previous=null, previousSettings, loading=false;
  async function reload() {
    if (loading) return;
    loading=true;
    try {
      const optional=name=>file(config,name).catch(e=>e.code==='ENOENT'?undefined:'');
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
      case 'rec.sync': return db.sync(p.cursor,p);
      case 'rec.bodies': return db.bodies(p.refs,p);
      case 'rec.item': return db.item(p.id);
      case 'rec.media': return media(db,p);
      case 'rec.read': return db.read(p);
      case 'rec.receipt': return db.receipt(p.operationId);
      // @relation(RF-SW-REC-DOC-004, scope=line, role=Implementation)
      default: demand(false,404); // No catalog, description lookup, or playback dispatch.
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
  console.error('REC unavailable: check checkout-relative config and state directories and private key.');
  process.exitCode=1;
}
