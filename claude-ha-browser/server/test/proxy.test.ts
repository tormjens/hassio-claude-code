import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { startProxy } from '../src/proxy.ts';

test('signs in with the real token and refuses writes', async (t) => {
  const seen: string[] = [];
  const upstream = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? '-'}`);
    res.end('ok');
  });
  const commands: Array<Record<string, unknown>> = [];
  new WebSocketServer({ server: upstream, path: '/core/websocket' }).on('connection', (ws) => {
    ws.on('message', (d) => {
      commands.push(JSON.parse(d.toString()));
      ws.send(JSON.stringify({ echo: commands.length }));
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const proxy = await startProxy({ coreUrl: url, supervisorUrl: url, token: 'real', log() {} });
  t.after(() => {
    proxy.close();
    upstream.close();
    upstream.closeAllConnections();
  });

  await fetch(`${proxy.url}/static/x.js`, { headers: { authorization: 'Bearer proxy' } });
  await fetch(`${proxy.url}/api/config?a=1`, { headers: { authorization: 'Bearer proxy' } });
  assert.deepEqual(seen, ['GET /static/x.js -', 'GET /core/api/config?a=1 Bearer real']);
  assert.equal((await fetch(`${proxy.url}/api/services/light/turn_on`, { method: 'POST' })).status, 403);
  assert.equal((await fetch(`${proxy.url}/api/hassio/addons`)).status, 403);
  assert.equal(seen.length, 2);

  const ws = new WebSocket(`${proxy.url.replace('http', 'ws')}/api/websocket`);
  await once(ws, 'open');
  // Sent at once, as the frontend does, before the upstream side is connected.
  ws.send(JSON.stringify({ type: 'auth', access_token: 'proxy' }));
  await once(ws, 'message');
  ws.send(JSON.stringify({ id: 1, type: 'call_service', domain: 'lock', service: 'unlock' }));
  const [refusal] = await once(ws, 'message');
  assert.match(String(refusal), /"id":1.*"success":false.*only reads/);
  ws.send(JSON.stringify({ id: 2, type: 'get_states' }));
  await once(ws, 'message');
  assert.deepEqual(commands, [{ type: 'auth', access_token: 'real' }, { id: 2, type: 'get_states' }]);
  ws.close();
});
