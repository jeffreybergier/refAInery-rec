import { key } from './identity.mts';
import { canonical, literal, profile, maxDocumentBytes } from './document-text.mts';

export const identifier = s => typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
export function demand(ok,status=400) {
  if (!ok) throw Object.assign(new Error('REC request rejected'),{status});
}
export const unavailable = {profile,state:'unavailable'};
export const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
export const maxResponseBytes = 1_048_576;
const pageBytes = 65_536;

export function selector(params, allowed) {
  demand(params && typeof params==='object' && !Array.isArray(params) &&
    Object.keys(params).every(k=>allowed.includes(k)));
  demand(params.format===undefined || params.format==='doc-v1');
  return params.format==='doc-v1';
}

// @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
export function publication(id, body, images, state) {
  demand(['ready','unavailable','oversized'].includes(state),503);
  body=canonical(body);
  const bytes=Buffer.byteLength(body);
  if (bytes>maxDocumentBytes) state='oversized';
  if (state!=='ready') { body=''; images={}; }
  const assets=Object.keys(images).sort();
  const ordered=Object.fromEntries(assets.map(id=>[id,images[id]]));
  const descriptor=state==='ready' ? {profile,state,revision:key(profile,body,assets),bytes,assets} : {profile,state};
  return {ref:key(id,profile,state,body,ordered), body, images:JSON.stringify(ordered), descriptor};
}
// @relation(RF-SW-REC-DOC-002, scope=range_end)

// Catalog adapters may publish supplied text through the same storage and page
// contract as articles. This projection has no catalog, I/O, or action boundary.
// @relation(RF-SW-REC-DOC-004, scope=range_start, role=Implementation)
export function publishDescription(id, description) {
  if (typeof description!=='string') return publication(id,'',{},'unavailable');
  const text=canonical(description);
  if (Buffer.byteLength(text)>maxDocumentBytes) return publication(id,'',{},'oversized');
  return publication(id,literal(text),{},'ready');
}
// @relation(RF-SW-REC-DOC-004, scope=range_end)

// @relation(RF-SW-DOC-007, scope=range_start, role=Implementation)
function scalar(bytes, at) { return at===bytes.length || (bytes[at] & 0xc0)!==0x80; }
export function legacyPage(body) {
  const bytes=Buffer.from(body);
  if (bytes.length<=262144) return body;
  let end=262144-3;
  while (!scalar(bytes,end)) end--;
  return bytes.toString('utf8',0,end)+'…';
}

export function continuation(revision, offset, count) {
  if (revision===undefined && offset===undefined) return {offset:0};
  demand(count===1 && identifier(revision));
  demand(typeof offset==='number' || (typeof offset==='string' && /^(?:0|[1-9]\d{0,6})$/.test(offset)));
  offset=Number(offset);
  demand(Number.isSafeInteger(offset) && offset>=0 && offset<=maxDocumentBytes);
  return {revision,offset};
}

export function page(body, descriptor, {revision,offset}) {
  if (revision!==undefined) demand(descriptor.revision===revision,409);
  if (descriptor.state!=='ready') return descriptor;
  const bytes=Buffer.from(body);
  demand((offset===0 || offset<bytes.length) && scalar(bytes,offset));
  let end=Math.min(offset+pageBytes,bytes.length);
  while (!scalar(bytes,end)) end--;
  return {...descriptor,offset,nextOffset:end<bytes.length ? end : null,markdown:bytes.toString('utf8',offset,end)};
}

// Reserve descriptor space for every requested owner before promoting pages.
// Bound actual JSON bytes, including expansion of control chars and quotes.
export function batch(rows) {
  const bodies=rows.map(({ref,descriptor})=>({ref,document:descriptor}));
  const value={bodies};
  let budget=maxResponseBytes-jsonBytes(value);
  demand(budget>=0,503);
  for (const [i,{ref,document}] of rows.entries()) {
    const full={ref,document}, extra=jsonBytes(full)-jsonBytes(bodies[i]);
    if (extra<=budget) { bodies[i]=full; budget-=extra; }
  }
  return value;
}
// @relation(RF-SW-DOC-007, scope=range_end)
