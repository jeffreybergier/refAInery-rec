import WebSocket from 'ws';

// @relation(RF-SW-REC-001, scope=range_start, role=Implementation)
export function connect(port, key, dispatch, signal) {
  return new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/modules/rec`, 'refainery.module.v2', {
      headers: { Authorization: `Bearer ${key}` }, handshakeTimeout: 3000,
      perMessageDeflate: false, maxPayload: 16384,
    });
    let registered = false, busy = 0;
    const stop = () => ws.terminate();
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
      resolve();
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
      if (busy >= 8) return fail(503);
      busy++;
      try { send({ id, result: await dispatch(method, params ?? {}) }); }
      catch (error) { fail(error.status ?? 503); }
      finally { busy--; }
    });
  });
}
// @relation(RF-SW-REC-001, scope=range_end)
