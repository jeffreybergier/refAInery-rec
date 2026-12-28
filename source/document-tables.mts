import type {Element, ElementContent} from 'hast';
import {ConversionLimit} from './document-text.mts';

export const element = (tagName: string, children: ElementContent[], properties: Element['properties'] = {}): Element =>
  ({type:'element', tagName, properties, children});
const elements = (node: Element) => node.children.filter((c): c is Element => c.type === 'element');
const text = (value: string): ElementContent => ({type:'text', value});
export function prose(node: ElementContent): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  if (node.tagName === 'img') return String(node.properties.alt || '');
  if (node.tagName === 'br') return '\n';
  const value = node.children.map(prose).join('');
  return /^(p|div|li|pre|tr|td|th|caption|h[1-6]|blockquote|section|article|figcaption)$/.test(node.tagName) ? `\n${value}\n` : value;
}
const flatten = (rows: Element[][]) => rows.map(row => element('div',row.map(cell => element('div',cell.children))));
const span = (value: unknown) => Math.max(1, Number(value) || 1);
const inlineCell = (node: ElementContent): boolean => node.type === 'text' || (node.type === 'element' &&
  /^(a|b|strong|i|em|s|del|code|img|span)$/.test(node.tagName) && node.children.every(inlineCell));

// @relation(RF-SW-DOC-004, scope=range_start, role=Implementation)
// Return only small rectangular data tables to the generic GFM converter.
// Layout cells stay in flow; complex data carries explicit header paths.
export function table(node: Element, charge: (bytes: number) => void): Element[] {
  const groups = elements(node);
  const directRows = groups.flatMap(c => c.tagName === 'tr' ? [c] :
    /^(thead|tbody|tfoot)$/.test(c.tagName) ? elements(c).filter(r => r.tagName === 'tr') : []);
  const rows = directRows.map(r => elements(r).filter(c => /^(td|th)$/.test(c.tagName)));
  const captions = groups.filter(c => c.tagName === 'caption').map(c => element('p',c.children));
  const noHeaders = !rows.some(r => r.some(c => c.tagName === 'th')) && !groups.some(c => c.tagName === 'thead');
  if (!rows.length || noHeaders || /^(presentation|none)$/i.test(String(node.properties.role))) {
    return [...captions,...flatten(rows)];
  }
  const width = rows[0].length;
  const headRows=new Set(groups.filter(c=>c.tagName==='thead').flatMap(elements));
  const simple = width>0 && width<=64 && (rows[0].every(c => c.tagName === 'th') || headRows.has(directRows[0])) &&
    rows.every((row,i) => row.length === width && row.every(c => (i === 0 || c.tagName === 'td') &&
      span(c.properties.colSpan) === 1 && span(c.properties.rowSpan) === 1 && c.children.every(inlineCell) &&
      !c.properties.headers && !/^(row|rowgroup)$/.test(String(c.properties.scope))));
  if (simple) {
    return [...captions,element('table', [element('thead',[element('tr',rows[0])]),...rows.slice(1).map(r=>element('tr',r))])];
  }

  if (rows.length>256 || rows.some(r=>r.length>64)) throw new ConversionLimit();
  type Cell = {node: Element; r: number; c: number; end: number; label: string};
  const grid: (Cell | undefined)[][] = rows.map(() => []);
  const cells: Cell[] = [];
  for (const [r,row] of rows.entries()) {
    let c = 0;
    for (const node of row) {
      const cols = span(node.properties.colSpan), height = span(node.properties.rowSpan);
      // Bound span geometry before expanding it. A table that cannot fit
      // gets the explicit limit state, not a misleading set of values.
      while (c+cols <= 64 && grid[r].slice(c,c+cols).some(Boolean)) c++;
      if (c + cols > 64) throw new ConversionLimit();
      const cell = {node,r,c,end:c+cols,label:node.children.map(prose).join('').replace(/\s+/g,' ').trim()};
      cells.push(cell);
      for (let y=r;y<Math.min(rows.length,r+height);y++) {
        for (let x=c;x<c+cols;x++) grid[y][x] ??= cell;
      }
      c += cols;
    }
  }
  const headers = cells.filter(c => c.node.tagName === 'th' || headRows.has(directRows[c.r]));
  const headerSet = new Set(headers);
  const byId = new Map(headers.filter(h=>h.node.properties.id).map(h=>[String(h.node.properties.id),h]));
  const labelsUsed = new Set<Cell>();
  const values = cells.filter(c => !headerSet.has(c)).map(cell => {
    const explicit = String(cell.node.properties.headers || '').split(/\s+/).map(id=>byId.get(id)).filter(h=>h !== undefined);
    const path = new Set(explicit);
    if (!path.size) {
      for (let y=0;y<cell.r;y++) for (let x=cell.c;x<cell.end;x++) {
        const above=grid[y][x];
        if (above && headerSet.has(above) && !/^(row|rowgroup)$/.test(String(above.node.properties.scope))) path.add(above);
      }
      for (let x=0;x<cell.c;x++) {
        const beside=grid[cell.r][x];
        if (beside && headerSet.has(beside) && !/^(col|colgroup)$/.test(String(beside.node.properties.scope))) path.add(beside);
      }
    }
    for (const header of path) labelsUsed.add(header);
    const labels = [...path].map(h=>h.label).filter(Boolean);
    charge(labels.reduce((n,s)=>n+Buffer.byteLength(s)+4,0));
    return element('div', [...(labels.length ? [text(`${labels.join(' / ')}: `)] : []),...cell.node.children]);
  });
  return [...captions,...headers.filter(h=>!labelsUsed.has(h)).map(h=>element('div',h.node.children)),...values];
}
// @relation(RF-SW-DOC-004, scope=range_end)
