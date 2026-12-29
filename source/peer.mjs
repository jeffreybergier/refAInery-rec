import WebSocket from 'ws';
import { isMediaMethod } from './media-dispatch.mjs';

// The envelope has already parsed as JSON. Scan only string/object tokens,
// ignoring punctuation inside strings, to catch duplicate decoded keys.
function duplicateKey(json) {
  const objects=[];
  for (const match of json.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?|[{}]/gu)) {
    if (match[0]==='{') objects.push(new Set());
    else if (match[0]==='}') objects.pop();
    else if (match[1]) {
      const key=JSON.parse(match[0].slice(0,-match[1].length));
      const current=objects.at(-1);
      if (current.has(key)) return true;
      current.add(key);
    }
  }
  return false;
}

// @relation(RF-SW-REC-001, scope=range_start, role=Implementation)
export function connect(port, key, dispatch, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/modules/rec`, 'refainery.module.v2', {
      headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 3000,
      perMessageDeflate: false, maxPayload: 16384,
    });
    let registered = false, busy = 0, closed=false;
    const delivery=new AbortController();
    const stop = () => { delivery.abort(); ws.terminate(); };
    const deadline = setTimeout(stop, 6000);
    const send = message => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 8 * 1024 * 1024) return stop();
      ws.send(JSON.stringify({ jsonrpc: '2.0', ...message }), error => { if (error) stop(); });
    };
    ws.on('error', stop);
    ws.on('open', () => send({ id: 'register', method: 'noc.register' }));
    ws.on('close', () => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', stop);
      delivery.abort(); closed=true;
      if (!busy) resolve();
    });
    signal?.addEventListener('abort', stop, { once: true });
    ws.on('message', async (data, binary) => {
      let msg;
      try { if (!binary) msg = JSON.parse(data); } catch { return stop(); }
      if (msg?.jsonrpc !== '2.0' || typeof msg.id !== 'string') return stop();
      const { id, method, params } = msg;
      if (!registered) {
        if (id !== 'register' || msg.result?.registered !== true) return stop();
        registered = true;
        clearTimeout(deadline);
        return;
      }
      const fail = status => send({ id, error: { code: -32000, message: 'REC request failed', data: { status } } });
      const isMedia=isMediaMethod(method);
      const podcast=method==='rec.podcast' || method==='rec.play' || method==='rec.audio';
      if ((isMedia || podcast) && duplicateKey(data.toString()))
        return isMedia ? send({id,result:{error:'invalid_request'}}) : fail(400);
      if (busy >= 8) return isMedia ? send({id,result:{error:'rec_unavailable'}}) : fail(503);
      if (delivery.signal.aborted) return;
      busy++;
      try {
        const result=await dispatch(method,isMedia ? params : (params ?? {}),delivery.signal);
        if (!delivery.signal.aborted) send({id,result});
      } catch (error) { if (!delivery.signal.aborted) fail(error.status ?? 503); }
      finally { if (!--busy && closed) resolve(); }
    });
  });
}
// @relation(RF-SW-REC-001, scope=range_end)
