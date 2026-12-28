// @relation(RF-SW-REC-DOC-001, scope=range_start, role=Implementation)
export const profile = 'rf-md-1';
export const maxDocumentBytes = 2_097_152;
export class ConversionLimit extends Error {}
export const canonical = (value: string) => value.toWellFormed().replace(/\0/g, '\ufffd').replace(/\r\n?/g, '\n');

// @relation(RF-SW-DOC-002, scope=line, role=Implementation)
export function literal(value: string): string {
  const source = canonical(value);
  // Markdown paragraphs collapse extra blank lines and discard boundary LFs.
  // Switch to exact preformatted text when a paragraph cannot carry them.
  if (/^\n|\n$|\n\n\n/.test(source)) {
    let longest = 2;
    for (const run of source.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
    const fence = '`'.repeat(longest + 1);
    return `${fence}\n${source}\n${fence}`;
  }
  return source.replace(/[^\n]+/g, line => line.replace(/[!-/:<-@\[-`{-~]/g, '\\$&')
    .replace(/^[ \t]+|[ \t]+$|\t| {2,}/g, spaces => spaces.replace(/ /g, '&#32;').replace(/\t/g, '&#9;')))
    .replace(/([^\n])\n/g, '$1  \n');
}
// @relation(RF-SW-REC-DOC-001, scope=range_end)
