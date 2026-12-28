import { createHash } from 'node:crypto';
import { constants as C } from 'node:fs';
import { open, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { ProviderError } from './tools.mjs';

const LIMIT = 256 * 1024;
const SIGNING_COOKIE = /^(?:SAPISID|__Secure-[13]PAPISID)$/;
const ACCOUNT_COOKIE = /^(?:SAPISID|__Secure-[13]PAPISID|SID|__Secure-[13]PSID|LOGIN_INFO)$/;
const OPERATION = /^yt-op-[A-Za-z0-9]{6}$/;
const OWNED_PRIVATE = (stat) => stat.uid === process.getuid() && (stat.mode & 0o7077) === 0;

export async function openPrivateDir(path) {
  const handle = await open(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    if (!OWNED_PRIVATE(await handle.stat())) throw new Error('Expected private directory');
    return handle;
  } catch (e) { await handle.close(); throw e; }
}
export const fdPath = handle => `/proc/self/fd/${handle.fd}`;

// @relation(RF-SW-MEDIA-REC-022, RF-SW-MEDIA-REC-024, scope=range_start, role=Implementation)
function validateJar(bytes, now) {
  const lines = bytes.toString('latin1').split(/\r?\n/);
  if (!/^# (?:Netscape HTTP|HTTP) Cookie File\s*$/.test(lines.shift())) throw new ProviderError('auth_invalid');
  const values = new Set();
  const account = new Map();
  for (let line of lines) {
    if (line.startsWith('#HttpOnly_')) line = line.slice(10);
    else if (!line || line.startsWith('#')) continue;
    const [domain, subdomains, path, secure, expiry, name, value, ...rest] = line.split('\t');
    if (rest.length || !/^\.?(?:[a-z0-9-]+\.)*youtube\.com$/i.test(domain)
        || subdomains !== (domain.startsWith('.') ? 'TRUE' : 'FALSE') || !/^\/[!-~]*$/.test(path)
        || !/^(?:TRUE|FALSE)$/.test(secure) || !/^\d{1,13}$/.test(expiry)
        || !/^[!#$%&'*+.^_`|~\w-]+$/.test(name) || !/^[\x20-\x7e]*$/.test(value)) {
      throw new ProviderError('auth_invalid');
    }
    if (value && (value.length >= 8 || ACCOUNT_COOKIE.test(name))) values.add(value);
    // Match yt-dlp's authentication prerequisites on https://www.youtube.com/.
    if (value && secure === 'TRUE' && path === '/' && /^(?:\.youtube\.com|\.?www\.youtube\.com)$/i.test(domain)
        && (name === 'LOGIN_INFO' || SIGNING_COOKIE.test(name))) {
      const key = name === 'LOGIN_INFO' ? 'login' : 'signing';
      account.set(key, account.get(key) || +expiry === 0 || +expiry > now / 1000);
    }
  }
  if (account.size !== 2) throw new ProviderError('auth_invalid');
  if (!account.get('login') || !account.get('signing')) throw new ProviderError('auth_expired');
  return values;
}

export async function readCredential(cookieFile, now) {
  let parent, file;
  try {
    parent = await openPrivateDir(dirname(cookieFile));
    // Pin the checked parent while opening the leaf; O_NONBLOCK prevents FIFO hangs.
    file = await open(join(fdPath(parent), basename(cookieFile)), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid !== BigInt(process.getuid()) || (before.mode & 0o7077n) !== 0n
        || before.nlink !== 1n || before.size > BigInt(LIMIT) || before.size === 0n) throw new ProviderError('auth_invalid');
    const data = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < data.length) {
      const { bytesRead } = await file.read(data, length, data.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (length !== Number(before.size) || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new ProviderError('auth_invalid');
    }
    const bytes = data.subarray(0, length);
    const values = validateJar(bytes, now);
    return { bytes, values, digest: createHash('sha256').update(bytes).digest('hex') };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(e?.code === 'ENOENT' ? 'auth_missing' : 'auth_invalid');
  } finally {
    await file?.close();
    await parent?.close();
  }
}
// @relation(RF-SW-MEDIA-REC-022, RF-SW-MEDIA-REC-024, scope=range_end)

// @relation(RF-SW-MEDIA-REC-023, scope=range_start, role=Implementation)
export async function purgeOperations(tempRoot) {
  const dir = await openPrivateDir(tempRoot);
  try {
    const entries = await readdir(fdPath(dir), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !OPERATION.test(entry.name)) continue;
      const path = join(fdPath(dir), entry.name);
      const candidate = await openPrivateDir(path).catch(() => null);
      if (!candidate) continue;
      await candidate.close();
      await rm(path, { recursive: true, force: true });
    }
  } finally { await dir.close(); }
}
// @relation(RF-SW-MEDIA-REC-023, scope=range_end)
