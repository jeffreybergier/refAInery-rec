import { isAbsolute, join, relative } from 'node:path';

// Machine-specific locations belong to the launcher. Anchor the supplied path
// at the checkout even when Node was started from a different directory.
export function checkoutPath(path) {
  if (!path || isAbsolute(path) || path.startsWith('~')) throw new Error('Expected a checkout-relative path');
  return join(relative(process.cwd(), import.meta.dirname), '..', path);
}
