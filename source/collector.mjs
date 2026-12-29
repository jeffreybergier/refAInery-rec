import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { demand } from './document-wire.mjs';
import { feed, link } from './feeds.mjs';

// @relation(RF-SW-REC-003, scope=range_start, role=Implementation)
export function publicAddress(address) {
  if (!isIP(address)) return false;
  const ip=ipaddr.process(address);
  return ip.range()==='unicast' && (ip.kind()==='ipv4' || (ip.parts[0] & 0xe000)===0x2000);
}
function stream(url,headers,addr,signal) {
  return new Promise((resolve,reject)=>{
    const client=url.protocol==='https:' ? https : http;
    // Keep Host, SNI and certificate checks on the original host, but connect
    // to the checked address without a pool or proxy.
    const req=client.get(url,{agent:false,signal,headers,family:addr.family,autoSelectFamily:false,
      lookup:(_host,_options,cb)=>cb(null,addr.address,addr.family)},res=>{
      // The caller may reject headers before it starts consuming the body.
      res.on('error',()=>{});
      resolve({status:res.statusCode,headers:res.headers,body:res});
    });
    req.on('error',reject);
    req.setTimeout(20000,()=>req.destroy(new Error('Publisher response idle')));
  });
}
export function untilAbort(signal,action,dispose) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted(); return action();}).then(result=>{
      if (signal.aborted) dispose?.(result);
      else resolve(result);
    }).catch(reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}
// A header selector (audio) scopes Range and If-Range to one effective URL.
// Plain header objects (feeds) retain validators only on same-origin redirects.
export async function publicRequest(input,headers,{resolve=lookup,get=stream,signal=AbortSignal.timeout(10000)}={}) {
  let target=link(input);
  for (let i=0;i<=4;i++) {
    demand(target);
    const url=new URL(target), host=url.hostname.replace(/^\[|\]$/g,'');
    const family=isIP(host);
    const addresses=family ? [{address:host,family}] : await untilAbort(signal,()=>resolve(host,{all:true}));
    demand(addresses.length && addresses.every(a=>isIP(a.address)===a.family && publicAddress(a.address)));
    const addr=addresses.find(a=>a.family===4) || addresses[0];
    const selected=typeof headers==='function' ? headers(target) : headers;
    const result=await untilAbort(signal,()=>get(url,
      {'User-Agent':'refAInery-REC/1','Accept-Encoding':'identity',...selected},addr,signal),r=>r.body?.destroy?.());
    if (![301,302,303,307,308].includes(result.status)) return {...result,url:target};
    result.body?.destroy?.();
    target=link(result.headers.location,url);
    if (typeof headers!=='function' && target && new URL(target).origin!==url.origin) headers={};
  }
  demand(false);
}
export async function download(input,headers={},resolve,get) {
  const signal=AbortSignal.timeout(10000);
  const result=await publicRequest(input,headers,{resolve,get,signal});
  const {body,...response}=result;
  try {
    const encoding=response.headers['content-encoding'];
    if (!body || response.status!==200 || encoding && encoding!=='identity') return response;
    const chunks=[];
    let size=0;
    for await (const chunk of body) {
      size+=chunk.length;
      demand(size<=4194304);
      chunks.push(chunk);
    }
    return {...response,bytes:Buffer.concat(chunks)};
  } finally { body?.destroy?.(); }
}
export async function collect(db,now=Date.now(),load=download) {
  const queue=db.due(now);
  async function worker() {
    while (queue.length) {
      const source=queue.shift();
      let retry=0;
      try {
        const validators={};
        if (source.etag) validators['If-None-Match']=source.etag;
        if (source.modified) validators['If-Modified-Since']=source.modified;
        const {url,status,headers,bytes}=await load(source.url,validators);
        if (status===429 || status===503) {
          const hint=headers['retry-after'];
          retry=(Number(hint)*1000 || Date.parse(hint)-now || 0);
        }
        demand(status===200 || (status===304 && Object.keys(validators).length));
        const items=status===304 ? null : feed(new TextDecoder('utf-8',{fatal:true}).decode(bytes),source.url,url);
        db.receive(source,items,headers,now);
      } catch { db.fail(source,now,retry); }
    }
  }
  await Promise.all(Array.from({length:4},worker));
}
// @relation(RF-SW-REC-003, scope=range_end)

// @relation(RF-SW-REC-012, scope=range_start, role=Implementation)
function dimensions(buf,mime) {
  if (mime==='image/png' && buf.length>=33 && buf.subarray(0,8).toString('hex')==='89504e470d0a1a0a' &&
      buf.toString('ascii',12,16)==='IHDR') return [buf.readUInt32BE(16),buf.readUInt32BE(20)];
  if (mime==='image/jpeg' && buf.length>=12 && buf.readUInt16BE(0)===0xffd8) {
    for (let i=2;i+9<buf.length && buf[i]===255;) {
      const tag=buf[i+1], n=buf.readUInt16BE(i+2);
      if (n<2 || i+2+n>buf.length) break;
      if ([192,193,194].includes(tag)) return [buf.readUInt16BE(i+7),buf.readUInt16BE(i+5)];
      i+=2+n;
    }
  }
  return [0,0];
}
// @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
export async function media(db,params,load=download) {
  const resolveImage=()=>db.image(params.id,params.asset,params);
  const {bytes,status,headers}=await load(resolveImage());
  // A refresh can revoke the ref while the bounded proxy request is in flight.
  if (params.ref!==undefined) resolveImage();
  demand(status===200 && bytes && bytes.length<=2097152,404);
  const mime=headers['content-type']?.split(';')[0].toLowerCase();
  const [w,h]=dimensions(bytes,mime);
  demand(w && h && w<=4096 && h<=4096 && w*h<=1048576,404);
  return {mime,data:bytes.toString('base64')};
}
// @relation(RF-SW-REC-DOC-002, scope=range_end)
// @relation(RF-SW-REC-012, scope=range_end)
