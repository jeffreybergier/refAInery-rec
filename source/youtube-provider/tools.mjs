import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const PLUGINS = fileURLToPath(new URL('./plugins', import.meta.url));
const PROBE = fileURLToPath(new URL('./yt-dlp-probe.json', import.meta.url));

export class ProviderError extends Error {
  constructor(code, { retryAt = null } = {}) {
    super('YouTube provider operation failed');
    this.name = 'ProviderError';
    this.code = code;
    this.retryAt = retryAt;
  }
}

export const abortError = () => new DOMException('YouTube provider operation cancelled', 'AbortError');
export function checkAbort(signal) {
  if (signal?.aborted) throw abortError();
}
export const localFailure = (error, otherwise) => new ProviderError(
  error?.code === 'ENOENT' ? 'dependency_missing'
    : ['ENOSPC', 'EDQUOT'].includes(error?.code) ? 'no_space' : otherwise,
);

// @relation(RF-SW-MEDIA-REC-021, RF-SW-MEDIA-REC-023, scope=range_start, role=Implementation)
export function systemRun(executable, args, { cwd, env, signal, onStdout, onStderr }) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env: { PATH: '/usr/bin:/bin', ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: false, detached: true,
    });
    let error, killTimer;
    const killGroup = (sig) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); } catch { /* Already gone. */ }
    };
    const stop = () => {
      if (killTimer) return;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => killGroup('SIGKILL'), 750);
      killTimer.unref();
    };
    const consume = (callback) => (bytes) => {
      if (error || signal?.aborted) return;
      try { callback?.(bytes); } catch (e) { error = e; stop(); }
    };
    child.stdout.on('data', consume(onStdout));
    child.stderr.on('data', consume(onStderr));
    child.on('error', (e) => { error ??= e; });
    for (const pipe of [child.stdout, child.stderr]) pipe.on('error', (e) => { error ??= e; stop(); });
    child.once('close', (exitCode) => {
      if (killTimer) killGroup('SIGKILL');
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(abortError());
      else if (error) reject(error);
      else resolve({ exitCode: exitCode ?? -1 });
    });
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
}

// @relation(RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
const FIFTEEN_MINUTES = 900_000;
const LAST_WIRE_TIME = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
function retryAfter(value, now) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Math.min(LAST_WIRE_TIME, now + Number(value) * 1000);
  const deadline = Date.parse(value);
  return Number.isFinite(deadline) ? Math.min(LAST_WIRE_TIME, Math.max(0, deadline)) : 0;
}
// @relation(RF-SW-MEDIA-REC-028, scope=range_end)
export function throttle(now, value) {
  return new ProviderError('throttled', { retryAt: retryAfter(value, now) || now + FIFTEEN_MINUTES });
}

// @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_start, role=Implementation)
function extractorFailure(stderr, exitCode, mode, now) {
  // Diagnostics are private and never rendered or attached as error causes.
  const reports = stderr.split(/\r?\n/).filter(line => /^(?:ERROR|WARNING): /.test(line)).join('\n');
  const waits = /^REC-RETRY-AFTER: ([^\r\n]+)/gm;
  if (waits.test(stderr) || /\b(?:HTTP Error 429|429 Too Many Requests|rate[- ]limit(?:ed)? by YouTube)\b/i.test(reports)) {
    waits.lastIndex = 0;
    let deadline = 0;
    for (const [, value] of stderr.matchAll(waits)) deadline = Math.max(deadline, retryAfter(value.trim(), now));
    return new ProviderError('throttled', { retryAt: deadline ? Math.max(now, deadline) : now + FIFTEEN_MINUTES });
  }
  if (/provided YouTube account cookies are no longer valid|cookies (?:have )?expired|REC: provider rejected account authentication/i.test(reports)) {
    return new ProviderError(/cookies (?:have )?expired/i.test(reports) ? 'auth_expired' : 'auth_rejected');
  }
  if (mode === 'catalog' && (/Detected YouTube feed looping/i.test(stderr)
      || /incomplete (?:yt initial )?data|unconfirmed playlist continuation|unexpected response/i.test(reports))) {
    return new ProviderError('pagination');
  }
  if (!exitCode && !(mode === 'catalog' && reports)) return null;
  if (/no space left|quota exceeded/i.test(reports)) return new ProviderError('no_space');
  if (/sign in to confirm you.re not a bot/i.test(reports)) return throttle(now);
  // An individual video's access restrictions say nothing about jar validity.
  if (/private video|video unavailable|not available in your country|members.only|age.restrict|sign in to confirm your age/i.test(reports)) {
    return new ProviderError(mode === 'catalog' ? 'incomplete' : 'unavailable');
  }
  if (mode === 'catalog' && /login required|requires (?:authentication|login|cookies)|not logged in|unable to authenticate/i.test(reports)) {
    return new ProviderError('auth_rejected');
  }
  if (/timed? ?out|connection|network|unable to download|HTTP Error (?:50[0-9]|408)/i.test(reports)) {
    return new ProviderError('network');
  }
  return new ProviderError(mode === 'catalog' ? 'incomplete' : 'transient');
}
// @relation(RF-SW-MEDIA-REC-007, RF-SW-MEDIA-REC-024, RF-SW-MEDIA-REC-028, scope=range_end)

export function commands(run, cwd, now, { onBlocked = () => {} } = {}) {
  const observe = run === systemRun;
  const env = {
    PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd,
    XDG_DATA_HOME: cwd, XDG_STATE_HOME: cwd, LANG: 'C.UTF-8', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
  };
  async function invoke(executable, args, { signal, timeout = 60_000, limit = 1024 * 1024, stdout } = {}) {
    checkAbort(signal);
    const budget = new AbortController();
    const combined = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
    let overflow = false, outSize = 0, errSize = 0;
    const output = [], diagnosis = [];
    const timer = setTimeout(() => budget.abort(), timeout);
    timer.unref();
    try {
      const { exitCode } = await run(executable, args, {
        cwd, env, signal: combined,
        onStdout(chunk) {
          if (combined.aborted) return;
          if (stdout) return stdout(chunk);
          outSize += chunk.length;
          if (outSize > limit) { overflow = true; budget.abort(); }
          else output.push(chunk);
        },
        onStderr(chunk) {
          if (combined.aborted) return;
          errSize += chunk.length;
          if (errSize > 4 * 1024 * 1024) { overflow = true; budget.abort(); }
          else diagnosis.push(chunk);
        },
      });
      checkAbort(combined);
      return { exitCode, stdout: Buffer.concat(output).toString('utf8'), stderr: Buffer.concat(diagnosis).toString('utf8') };
    } catch (e) {
      if (combined.aborted) return { exitCode: -1, stdout: '', stderr: Buffer.concat(diagnosis).toString('utf8'),
        timeout: !overflow && budget.signal.aborted };
      throw e;
    } finally { clearTimeout(timer); }
  }
  async function ready(executable, signal) {
    const probeObserver = executable === 'yt-dlp' && observe;
    const args = probeObserver ? [...flags, '--simulate', '--load-info-json', PROBE]
      : [executable === 'yt-dlp' ? '--version' : '-version'];
    let result;
    try { result = await invoke(executable, args, { signal, timeout: 10_000 }); }
    catch (e) { checkAbort(signal); throw localFailure(e, 'dependency_missing'); }
    checkAbort(signal);
    if (result.exitCode !== 0 || (probeObserver && !/^REC-OBSERVER: 1$/m.test(result.stderr))) throw new ProviderError('dependency_missing');
  }
  // @relation(RF-SW-MEDIA-REC-009, RF-SW-MEDIA-REC-012, RF-SW-MEDIA-REC-022, RF-SW-MEDIA-REC-024, scope=range_start, role=Implementation)
  const flags = [
    '--ignore-config', '--no-plugin-dirs', ...(observe ? ['--plugin-dirs', PLUGINS] : []),
    '--no-cache-dir', '--no-remote-components', '--no-js-runtimes',
    '--js-runtimes', 'node:/usr/bin/node', '--no-mark-watched', '--no-exec', '--abort-on-error',
    '--no-check-formats', '--proxy', '', '--color', 'never', '--socket-timeout', '15', '--retries', '0',
    '--fragment-retries', '0', '--extractor-retries', '0', '--file-access-retries', '0', '--no-skip-unavailable-fragments',
    '--no-geo-bypass', '--no-playlist-reverse', '--no-lazy-playlist', '--fixup', 'never',
    '--use-extractors', 'youtube,youtube:tab(?:\\+rec-observer)?,youtube:playlist',
  ];
  async function extractor(args, { signal, mode, timeout, stdout, start } = {}) {
    // No awaits between the caller's durable start marker and the first spawn.
    checkAbort(signal);
    start?.();
    checkAbort(signal);
    let reply;
    try { reply = await invoke('yt-dlp', [...flags, '--cookies', 'cookies.txt', ...args], { signal, timeout, stdout, limit: 16 * 1024 * 1024 }); }
    catch (e) { checkAbort(signal); throw localFailure(e, 'transient'); }
    const error = extractorFailure(reply.stderr, reply.exitCode, mode, now());
    if (error && ['throttled', 'auth_rejected', 'auth_expired'].includes(error.code)) onBlocked(error);
    checkAbort(signal);
    if (reply.timeout && (!error || error.code === 'transient' || error.code === 'incomplete')) throw new ProviderError('network');
    if (error) throw error;
    if (observe && !/^REC-OBSERVER: 1$/m.test(reply.stderr)) throw new ProviderError('dependency_missing');
    if (observe && mode === 'catalog' && !/^REC-CATALOG-COMPLETE: 1$/m.test(reply.stderr)) throw new ProviderError('pagination');
    return reply.stdout;
  }
  // @relation(RF-SW-MEDIA-REC-009, RF-SW-MEDIA-REC-012, RF-SW-MEDIA-REC-022, RF-SW-MEDIA-REC-024, scope=range_end)
  async function av(executable, args, { signal, failure, timeout } = {}) {
    let result;
    try { result = await invoke(executable, args, { signal, timeout }); }
    catch (e) { checkAbort(signal); throw localFailure(e, failure); }
    checkAbort(signal);
    if (/no space left|quota exceeded/i.test(result.stderr)) throw new ProviderError('no_space');
    if (result.exitCode !== 0 || result.stderr.trim()) throw new ProviderError(failure);
    return result.stdout;
  }
  return { ready, extractor, av };
}
// @relation(RF-SW-MEDIA-REC-021, RF-SW-MEDIA-REC-023, scope=range_end)

export function decodeJSON(text, failure) {
  try { return JSON.parse(text); } catch { throw new ProviderError(failure); }
}
