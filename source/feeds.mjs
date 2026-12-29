import { SaxesParser } from 'saxes';
import { parseFragment } from 'parse5';
import { key } from './identity.mts';
import { convertHtml } from './document-html.mts';
import { canonical, literal, maxDocumentBytes, profile } from './document-text.mts';
import { audioKind, audioMime as canonicalAudioMime } from './podcast-audio-format.mjs';

export { key } from './identity.mts';
export function link(value, base) {
  if (!value?.trim()) return '';
  try {
    const u = new URL(value,base || undefined);
    if (/^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 2048) return u.href;
  } catch { /* Malformed publisher references are inert. */ }
  return '';
}
const check = ok => { if (!ok) throw new Error('Invalid feed or subscriptions'); };
const compact = (s, max=256) => Array.from(s.replace(/\s+/g,' ').trim().slice(0,max*2)).slice(0,max).join('');
function xml(input, base) {
  check(Buffer.byteLength(input) <= 4194304);
  const parser = new SaxesParser();
  const root = { nodes: [], base };
  const stack = [root];
  let count = 0;
  parser.on('doctype', () => check(false));
  parser.on('opentag', ({name,attributes:a}) => {
    check(stack.length <= 48 && ++count <= 60000);
    const parent = stack.at(-1);
    const split=name.indexOf(':');
    const ns=Object.create(parent.ns ?? null);
    for (const [k,v] of Object.entries(a)) if (k.startsWith('xmlns:')) ns[k.slice(6)]=v;
    if (a.xmlns!==undefined) ns['']=a.xmlns;
    const namespace=ns[split>0 ? name.slice(0,split) : ''];
    // RSS in the wild often uses undeclared content:encoded. Resolve known
    // names without requiring the entire document to be namespace-correct.
    if (split>0) {
      const uri=ns[name.slice(0,split)], local=name.slice(split+1);
      if (uri==='http://www.w3.org/2005/Atom' || uri==='http://www.w3.org/1999/xhtml') name=local;
      if (uri==='http://purl.org/rss/1.0/modules/content/') name='content:'+local;
      if (/^https?:\/\/www\.itunes\.com\/dtds\/podcast-1\.0\.dtd$/.test(uri ?? '') ||
          (uri===undefined && name.startsWith('itunes:'))) name='podcast:'+local;
    }
    const ownBase = link(a['xml:base'],parent.base);
    const node = { name:name.toLowerCase(), ns, namespace, a, nodes:[], base:ownBase || parent.base,
      explicitBase:!!ownBase || parent.explicitBase };
    parent.nodes.push(node);
    stack.push(node);
  });
  parser.on('closetag', () => stack.pop());
  const text = value => stack.at(-1).nodes.push(value);
  parser.on('text', text);
  parser.on('cdata', text);
  parser.write(input).close();
  return root.nodes.find(n => n.name);
}
const children = (n,name) => n.nodes.filter(c => c.name === name);
const child = (n,name) => children(n,name)[0];
const text = n => typeof n === 'string' ? n : n?.nodes.map(text).join('') || '';
const field = (n,name) => text(child(n,name)).trim();

// @relation(RF-SW-REC-002, scope=range_start, role=Implementation)
export function subscriptions(input) {
  const root = xml(input);
  check(root.name === 'opml' && children(root,'body').length === 1);
  const sources = new Map();
  function walk(node,path) {
    check(path.length <= 12);
    for (const n of node.nodes) {
      if (typeof n === 'string' && !n.trim()) continue;
      check(n.name === 'outline');
      const title = compact(n.a.title || n.a.text || '',96);
      if (n.a.xmlUrl !== undefined || n.a.xmlurl !== undefined) {
        const url = link(n.a.xmlUrl ?? n.a.xmlurl).split('#',1)[0];
        check(url && !children(n,'outline').length);
        const source = sources.get(url) ?? { id:key(url), url, title:title || new URL(url).hostname, paths:[] };
        if (!source.paths.some(p => JSON.stringify(p) === JSON.stringify(path))) source.paths.push(path);
        check(source.paths.length <= 32 && JSON.stringify(source.paths).length <= 8192);
        sources.set(url,source);
      } else {
        check(title && !/^(rss|atom|include)$/i.test(n.a.type));
        walk(n,[...path,title]);
      }
    }
  }
  walk(child(root,'body'),[]);
  return [...sources.values()];
}
// @relation(RF-SW-REC-002, scope=range_end)

// @relation(RF-SW-REC-004, scope=range_start, role=Implementation)
const escape = s => s.replace(/[\\*_`[\]<>!#~|]/g,'\\$&').replace(/^(\s*)([-+])/gm,'$1\\$2');
const hidden = new Set(['script','style','svg','iframe','object','embed','form','template','noscript','audio','video','head']);
// Frozen v0 projection: this is used only to reproduce old fallback keys.
// Never publish these bytes, or use this image map for a new body.
function legacyMarkdown(node, atom, base, images) {
  if (!node) return '';
  if (atom && !['html','xhtml','text/html','application/xhtml+xml'].includes(node.a.type)) return escape(text(node).trim());
  const tree = node.nodes.some(n => n.name) ? node : parseFragment(text(node));
  function render(n,depth=0,pre=false) {
    if (depth > 48) return '';
    const name = (n.tagName || n.name || '').replace(/^xhtml:/,'');
    if (hidden.has(name)) return '';
    if (typeof n === 'string' || n.nodeName === '#text') {
      const s = typeof n === 'string' ? n : n.value;
      return pre ? s.replaceAll('`','ˋ') : escape(s.replace(/\s+/g,' '));
    }
    const attr = k => n.a?.[k] ?? n.attrs?.find(a => a.name === k)?.value;
    const content = (n.nodes || n.childNodes || []).map(c => render(c,depth+1,pre || name==='pre' || name==='code')).join('');
    check(content.length <= 4194304);
    const block = s => `\n\n${s.trim()}\n\n`;
    if (name === 'img') {
      const url = link(attr('src'),n.base || base), alt = escape(compact(attr('alt') || 'Image'));
      if (!url || Object.keys(images).length >= 32) return alt;
      const id = key(url);
      images[id] = url;
      return `![${alt}](rec:${id})`;
    }
    if (name === 'a') {
      const url = link(attr('href'),n.base || base).replaceAll('(','%28').replaceAll(')','%29');
      return url && content.trim() ? `[${content}](${url})` : content;
    }
    if (/^h[1-6]$/.test(name)) return block('#'.repeat(Number(name[1]))+' '+content);
    if (['p','div','section','article','figure','tr'].includes(name)) return block(content);
    if (name === 'br') return '\n';
    if (name === 'hr') return block('---');
    if (name === 'blockquote') return block(content.trim().replace(/^/gm,'> '));
    if (name === 'li') return `\n- ${content.trim()}`;
    if (name === 'ol') { let i = 0; return block(content.replace(/^- /gm,() => `${++i}. `)); }
    if (name === 'ul') return block(content);
    if (name === 'pre') return block('```\n'+content+'\n```');
    if (name === 'code' && !pre) return '`'+content+'`';
    if (['b','strong'].includes(name)) return `**${content}**`;
    if (['i','em'].includes(name)) return `*${content}*`;
    return content;
  }
  return render(tree).replace(/\n{3,}/g,'\n\n').trim();
}

const htmlType = type => ['html','xhtml','text/html','application/xhtml+xml'].includes(type);
function html(node, base, illustrations) {
  const value = node.nodes.some(n=>n.name) ? node.nodes : text(node);
  return convertHtml(value,base,link,illustrations);
}
function normalize(node, atom, base) {
  if (!node || atom && node.a.src !== undefined) return {body:'',summary:'',images:{}};
  const type=node.a.type?.trim().toLowerCase();
  if (htmlType(type) || (!atom && !type)) return html(node,base);
  // Content with an unsupported MIME type (e.g. base64 binary) is not prose.
  if (type && !['text','text/plain'].includes(type)) return {body:'',summary:'',images:{}};
  const raw = canonical(text(node));
  const summary = compact(raw,180);
  if (!summary) return {body:'',summary,images:{}};
  if (Buffer.byteLength(raw)>maxDocumentBytes) return {body:'',summary,images:{},oversized:true};
  const body = literal(raw);
  return Buffer.byteLength(body)>maxDocumentBytes ? {body:'',summary,images:{},oversized:true} : {body,summary,images:{}};
}

// @relation(RF-SW-REC-POD-001, scope=range_start, role=Implementation)
const mediaLink = (value,base) => link(value,base).split('#',1)[0];
const integer = value => /^\d+$/.test(value ?? '') && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
function duration(value) {
  if (!/^(?:\d+:){0,2}\d+(?:\.\d{1,3})?$/.test(value)) return 0;
  const parts=value.split(':').map(Number);
  if (parts.slice(1).some(part=>part>=60)) return 0;
  const ms=Math.round(1000*parts.reduce((total,part)=>60*total+part,0));
  return Number.isSafeInteger(ms) ? ms : 0;
}
function artwork(n,atom) {
  const tagged=child(n,'podcast:image'), image=child(n,'image');
  return mediaLink(tagged?.a.href,tagged?.base) || (atom ?
    ['logo','icon'].map(name=>child(n,name)).map(node=>mediaLink(text(node),node?.base)).find(Boolean) ?? '' :
    mediaLink(text(image && child(image,'url')),image && child(image,'url')?.base));
}
function enclosure(n,atom) {
  for (const node of children(n,atom ? 'link' : 'enclosure')) {
    if (atom && node.a.rel?.trim().toLowerCase()!=='enclosure') continue;
    const audioMime=canonicalAudioMime(audioKind(node.a.type));
    if (!audioMime) continue;
    const audioUrl=mediaLink(atom ? node.a.href : node.a.url,node.base);
    if (!audioUrl) continue;
    const audioBytes=integer(node.a.length?.trim());
    return {audioUrl,audioMime,audioBytes};
  }
  return {audioUrl:'',audioMime:'',audioBytes:0};
}
// @relation(RF-SW-REC-POD-001, scope=range_end)

// @relation(RF-SW-REC-DOC-001, scope=range_start, role=Implementation)
// @relation(RF-SW-REC-DOC-003, scope=range_start, role=Implementation)
export function feed(input, source, base=source) {
  const root = xml(input,base), atom = root.name === 'feed';
  const channel = atom || root.name === 'rdf:rdf' ? root : root.name === 'rss' && child(root,'channel');
  check(channel);
  const nodes = children(channel,atom ? 'entry' : 'item');
  check(nodes.length <= 2000);
  const items = [];
  const showArtwork=artwork(channel,atom);
  for (const n of nodes) {
    const target = children(n,'link').find(c => !c.a.rel || c.a.rel === 'alternate');
    const url = link(atom ? target?.a.href : text(target),target?.base);
    const titleNode=child(n,'title');
    const title = compact(atom && htmlType(titleNode?.a.type) ? html(titleNode,titleNode.base,false).summary : field(n,'title'));
    const date = field(n,'published') || field(n,'pubdate') || field(n,'dc:date') || field(n,'updated');
    const guid = field(n,atom?'id':'guid');
    const full = child(n,atom?'content':'content:encoded'), summary = child(n,atom?'summary':'description');
    const convert = c => normalize(c,atom,c?.explicitBase ? c.base : url || n.base);
    let result = convert(full), kind = 'full';
    if (!result.body && !result.oversized) {
      result = convert(summary);
      kind = result.body || result.oversized ? 'summary' : 'link';
    }
    const audio=enclosure(n,atom);
    if (!url && kind==='link' && !title && !guid && !audio.audioUrl) continue;
    let identity;
    if (guid || url) identity = guid ? ['id',guid] : ['link',url];
    else {
      const oldTitle = compact(atom && titleNode?.a.type==='html' ? legacyMarkdown(titleNode,true,base,{})
        .replace(/[*`\\]/g,'') : field(n,'title'));
      let oldBody = '';
      if (!oldTitle) {
        const oldImages = {};
        const old = c => legacyMarkdown(c,atom,c?.a['xml:base'] ? c.base : n.base,oldImages);
        try {
          oldBody = old(full) || old(summary);
          if (Buffer.byteLength(oldBody)>262144) oldBody=Array.from(oldBody).slice(0,64000).join('')+'…';
        } catch {
          // v0 could not store this item; use raw alternatives, not V1 bytes.
          oldBody = key(text(full),text(summary));
        }
        if (!oldBody && !title) oldBody=key(text(full),text(summary));
      }
      // Only newly supported audio-only entries need this fallback. Do not
      // incorporate an enclosure into the existing prose item's identity.
      identity = !title && kind==='link' && audio.audioUrl ? ['enclosure',audio.audioUrl] : ['fallback',oldTitle,date,oldBody];
    }
    const id = key(source, identity);
    const state = result.oversized ? 'oversized' : kind==='link' ? 'unavailable' : 'ready';
    // @relation(RF-SW-REC-POD-001, scope=range_start, role=Implementation)
    const artworkUrl=artwork(n,atom) || showArtwork;
    const audioRef=audio.audioUrl ? key('podcast-audio',id,audio.audioUrl,audio.audioMime,audio.audioBytes) : '';
    // An alternate link can repeat the enclosure. Keep its identity input,
    // but don't turn a private transfer source into a client-facing link.
    const original=url.split('#',1)[0]===audio.audioUrl ? '' : url;
    items.push({ id, source:key(source), title:title || '(Untitled)', url:original, kind, body:result.body, images:result.images,
      profile, state, author:compact(atom ? field(child(n,'author') || child(channel,'author') || n,'name') :
        field(n,'author') || field(n,'dc:creator'),96), published:Date.parse(date) || 0,
      summary:compact(result.summary,180), ...audio, audioRef, artworkUrl, artwork:artworkUrl ? key('podcast-artwork',id,artworkUrl) : '',
      durationMs:duration(field(n,'podcast:duration')), season:integer(field(n,'podcast:season')),
      episode:integer(field(n,'podcast:episode')) });
    // @relation(RF-SW-REC-POD-001, scope=range_end)
  }
  return items;
}
// @relation(RF-SW-REC-DOC-003, scope=range_end)
// @relation(RF-SW-REC-DOC-001, scope=range_end)
// @relation(RF-SW-REC-004, scope=range_end)
