import type {Element, ElementContent, Root as HtmlRoot, RootContent} from 'hast';
import type {Root as MarkdownRoot, RootContent as MarkdownNode} from 'mdast';
import {key} from './identity.mts';
import {unified} from 'unified';
import rehypeParse from 'rehype-parse';
import rehypeRemark from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import {canonical, ConversionLimit, maxDocumentBytes} from './document-text.mts';
import {element, prose, table} from './document-tables.mts';

type XmlNode = {name: string; namespace?: string; a: Record<string,string>; nodes: (XmlNode|string)[]};
type Link = (value: string, base?: string) => string;
const drop = new Set('script style svg math iframe object embed form template noscript noembed noframes audio video head meta base link input button select textarea frame frameset applet canvas'.split(' '));
const allowed = new Set('a img p div section article aside main address header footer figure figcaption h1 h2 h3 h4 h5 h6 pre code b strong i em s strike del br hr blockquote ul ol li table thead tbody tfoot tr td th caption'.split(' '));
const exactPre = (nodes: ElementContent[]): string => nodes.map(n=>n.type === 'text' ? n.value :
  n.type === 'element' ? n.tagName === 'br' ? '\n' : exactPre(n.children) : '').join('');
const parser = unified().use(rehypeParse,{fragment:true});
const markdown = unified().use(rehypeRemark,{handlers:{pre: (_state,node) => ({type:'code',value:exactPre(node.children)})}})
  .use(remarkGfm,{tablePipeAlign:false,singleTilde:false})
  .use(remarkStringify,{bullet:'-', fences:true, emphasis:'*'});
const chars = (value: string, count: number) => Array.from(value.slice(0,count*2)).slice(0,count).join('').toWellFormed();
const text = (value: string): ElementContent => ({type:'text',value});
const small = (value: unknown) => /^\s*(?:0|1)(?:\.0+)?(?:px)?\s*$/i.test(String(value ?? ''));

function xhtml(nodes: XmlNode['nodes']): ElementContent[] {
  return nodes.flatMap(n=>{
    if (typeof n==='string') return [text(canonical(n))];
    if (n.namespace && !['http://www.w3.org/1999/xhtml','http://www.w3.org/2005/Atom'].includes(n.namespace)) return [];
    return [element(n.name,xhtml(n.nodes),{...n.a})];
  });
}
function target(value: unknown, base: string, link: Link) {
  if (typeof value !== 'string' || /[\x00-\x1f\x7f-\x9f\ufffd]/.test(value)) return '';
  if (/^(?:https?:)?[\\/]{2,}[^\\/?#]*@/i.test(value.trim())) return '';
  return link(value,base);
}

// @relation(RF-SW-REC-DOC-001, scope=range_start, role=Implementation)
// @relation(RF-SW-REC-DOC-002, scope=range_start, role=Implementation)
export function convertHtml(value: string | XmlNode['nodes'], base: string, link: Link, illustrations = true) {
  const images: Record<string,string> = {};
  const oversized = {body:'', summary:'', images:{}, oversized:true};
  let parsed: HtmlRoot;
  try {
    if (typeof value === 'string') {
      // Reject exceptionally dense input before the parser allocates the AST.
      let count=0;
      for (let i=value.indexOf('<');i!==-1;i=value.indexOf('<',i+1)) {
        if (++count > 60_000) return oversized;
      }
      parsed=parser.parse(canonical(value));
    } else parsed={type:'root',children:xhtml(value)};
  } catch (error) {
    if (error instanceof RangeError) return oversized;
    throw error;
  }
  let count=0, expansion=0;
  const charge = (bytes: number) => { if ((expansion+=bytes) > maxDocumentBytes) throw new ConversionLimit(); };
  // @relation(RF-SW-DOC-005, scope=range_start, role=Implementation)
  function clean(n: RootContent, parentBase: string, depth=0, pre=false): ElementContent[] {
    if (++count > 60_000 || depth > 48) throw new ConversionLimit();
    if (n.type === 'text') return [text(n.value)];
    if (n.type !== 'element') return [];
    const name=n.tagName, p=n.properties;
    const style=String(p.style || '');
    if (drop.has(name) || Object.hasOwn(p,'hidden') || String(p.ariaHidden ?? p['aria-hidden'])==='true' ||
      /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(style)) return [];
    const base=target(p.xmlBase ?? p['xml:base'],parentBase,link) || parentBase;
    if (name === 'img') {
      if (small(p.width) || small(p.height) || /(?:^|;)\s*(?:width|height)\s*:\s*(?:0|1)px\b/i.test(style)) return [];
      const alt=chars(String(p.alt ?? '').replace(/\s+/g,' ').trim(),256);
      const url=target(p.src,base,link);
      if (pre || !illustrations || !url) return alt ? [text(alt)] : [];
      const id=key(url);
      if (!Object.hasOwn(images,id) && Object.keys(images).length>=32) return alt ? [text(alt)] : [];
      images[id]=url;
      return [element('img',[],{alt:alt || 'Image',src:`rec:${id}`})];
    }
    const children=n.children.flatMap(c=>clean(c,base,depth+1,pre || name==='pre' || name==='code'));
    if (name==='a') {
      const href=target(p.href,base,link);
      return !pre && href ? [element(name,children,{href})] : children;
    }
    // @relation(RF-SW-DOC-005, scope=range_end)
    if (!allowed.has(name)) return [element('span',children)];
    const props: Element['properties']={};
    if (name==='ol') {
      const start=Number(p.start);
      if (Number.isInteger(start) && start>=0 && start<=999_900_000) props.start=start;
    }
    if (name==='td' || name==='th') {
      const span = (v: unknown) => Math.max(1,Math.min(1000,parseInt(String(v),10) || 1));
      props.rowSpan=span(p.rowSpan ?? p.rowspan);
      props.colSpan=span(p.colSpan ?? p.colspan);
      if (p.scope) props.scope=String(p.scope).toLowerCase();
      if (p.id) props.id=chars(String(p.id),256);
      if (p.headers) props.headers=chars(Array.isArray(p.headers) ? p.headers.join(' ') : String(p.headers),1024);
    }
    if (name==='table') return table(element(name,children,{role:String(p.role || '')}),charge);
    return [element(name,children,props)];
  }
  try {
    const tree: HtmlRoot={type:'root',children:parsed.children.flatMap(n=>clean(n,base))};
    const summary=chars(tree.children.map(n=>n.type==='element' || n.type==='text' ? prose(n) : '').join('')
      .replace(/\s+/g,' ').trim(),256);
    // Title previews have no links, images or formatting tokens.
    if (!illustrations || !summary) return {body:'',summary,images:{},oversized:false};
    const ast=markdown.runSync(tree) as unknown as MarkdownRoot;
    const used: Record<string,string>={};
    function assets(n: MarkdownRoot | MarkdownNode) {
      if (n.type==='image' && /^rec:[0-9a-f]{64}$/.test(n.url)) {
        const id=n.url.slice(4);
        if (Object.hasOwn(images,id)) used[id]=images[id];
      }
      if ('children' in n) for (const c of n.children) assets(c);
    }
    assets(ast);
    const body=canonical(markdown.stringify(ast).replace(/\n$/,''));
    return Buffer.byteLength(body) > maxDocumentBytes ? {...oversized,summary} : {body,summary,images:used,oversized:false};
  } catch (error) {
    if (error instanceof ConversionLimit) return oversized;
    throw error;
  }
}
// @relation(RF-SW-REC-DOC-002, scope=range_end)
// @relation(RF-SW-REC-DOC-001, scope=range_end)
