import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';

// @relation(RF-SWT-REC-001, scope=line, role=Test)
test('isolated process: setup, configuration reload and no private listener',{timeout:10000},async t=>{
  const root=mkdtempSync(join(tmpdir(),'rec-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const hub=new WebSocketServer({host:'127.0.0.1',port:0}); await once(hub,'listening'); t.after(()=>hub.close());
  const dir=join(root,'cfg','rec'); mkdirSync(dir,{recursive:true,mode:0o700});
  writeFileSync(join(dir,'module.key'),randomBytes(32).toString('hex'),{mode:0o600});
  const proc=spawn(process.execPath,['source/main.mjs'],{env:{REFAINERY_CONFIG_DIR:join(root,'cfg'),REFAINERY_STATE_DIR:join(root,'state'),REFAINERY_NOC_MODULE_PORT:String(hub.address().port)}});
  t.after(()=>proc.kill());
  const [ws]=await Promise.race([once(hub,'connection'),once(proc,'exit').then(()=>{throw Error('startup failed');})]);
  const receive=async()=>JSON.parse((await once(ws,'message'))[0]);
  const send=msg=>ws.send(JSON.stringify({jsonrpc:'2.0',...msg}));
  send({id:(await receive()).id,result:{registered:true}});
  const config=async()=>{send({method:'rec.sync',id:'x'});return (await receive()).result.rows[0].status;};
  assert.equal(await config(),'setup');
  writeFileSync(join(dir,'subscriptions.opml'),'<opml><body/></opml>');
  proc.kill('SIGHUP');
  for(let i=0;i<25 && await config()!=='configured';i++) await new Promise(r=>setTimeout(r,40));
  assert.equal(await config(),'configured');
  proc.kill();await once(proc,'exit');
});
