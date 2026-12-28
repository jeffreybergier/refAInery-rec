import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { demand } from './library.mjs';
import { feed, link } from './feeds.mjs';

// @relation(RF-SW-REC-003, scope=range_start, role=Implementation)
export function publicAddress(address) {
  if (!isIP(address)) return false;
  const ip=ipaddr.process(address);
  return ip.range()==='unicast' && (ip.kind()==='ipv4' || (ip.parts[0] & 0xe000)===0x2000);
}
function request(url,headers,addr,signal) {
  return new Promise((resolve,reject)=>{
    const client=url.protocol==='https:' ? https : http;
    // Keep the original host for Host, SNI and certificate checks. Pin lookup
    // to the checked address and disallow a pooled connection or proxy.
    const req=client.get(url,{agent:false,signal,headers,family:addr.family,autoSelectFamily:false,
      lookup:(_host,_options,cb)=>cb(null,addr.address,addr.family)},res=>{
      const status=res.statusCode, chunks=[];
      if (status!==200 || res.headers['content-encoding'] && res.headers['content-encoding']!=='identity') {
        res.destroy();
        return resolve({status,headers:res.headers});
      }
      let size=0;
      res.on('error',reject);
      res.on('data',chunk=>{
        size+=chunk.length;
        if (size>4194304) res.destroy(new Error('Oversize response'));
        else chunks.push(chunk);
      });
      res.on('end',()=>resolve({status,headers:res.headers,bytes:Buffer.concat(chunks)}));
    });
    req.on('error',reject);
  });
}
export async function download(input,headers={},resolve=lookup,get=request) {
  let target=link(input);
  const signal=AbortSignal.timeout(10000);
  for (let i=0;i<=4;i++) {
    demand(target);
    const url=new URL(target), host=url.hostname.replace(/^\[|\]$/g,'');
    const family=isIP(host);
    const addresses=family ? [{address:host,family}] : await Promise.race([
      resolve(host,{all:true}),new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))]);
    demand(addresses.length && addresses.every(a=>publicAddress(a.address)));
    const addr=addresses.find(a=>a.family===4) || addresses[0];
    const result=await get(url,{'User-Agent':'refAInery-REC/1','Accept-Encoding':'identity',...headers},addr,signal);
    if (![301,302,303,307,308].includes(result.status)) return {...result,url:target};
    target=link(result.headers.location,url);
    if (target && new URL(target).origin!==url.origin) headers={};
  }
  throw new Error('Redirect limit');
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
