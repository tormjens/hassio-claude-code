/**
 * A Home Assistant the browser can open without logging in.
 *
 * Static files come straight from Core, which serves them to anyone. API and
 * WebSocket traffic goes through the Supervisor with this add-on's own token,
 * so neither the page nor the user ever handles a credential. Because of that
 * the proxy listens on loopback only, and refuses anything but reads.
 */
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { isReadablePath, isReadCommand } from './guard.js';

export interface ProxyOptions {
  /** Where Core serves the frontend, e.g. http://homeassistant:8123. */
  coreUrl: string;
  supervisorUrl: string;
  token: string;
  log: (line: string) => void;
}

const BLOCKED = 'Blocked: the Claude Browser add-on only reads.';

export async function startProxy(opts: ProxyOptions): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const refuse = (status: number, message: string) => {
      res.writeHead(status, { 'Content-Type': 'text/plain' });
      res.end(message);
    };
    let target: URL;
    let isApi: boolean;
    try {
      // Normalised by URL, so "/api/../auth" is judged by where it leads.
      const { pathname, search } = new URL(req.url ?? '/', 'http://proxy');
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !isReadablePath(pathname)) {
        opts.log(`blocked ${req.method} ${pathname}`);
        refuse(403, BLOCKED);
        return;
      }
      isApi = pathname.startsWith('/api/');
      target = new URL(isApi ? `${opts.supervisorUrl}/core${pathname}${search}` : `${opts.coreUrl}${pathname}${search}`);
    } catch {
      refuse(400, 'Bad request');
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, host: target.host };
    delete headers.connection;
    delete headers.authorization;
    if (isApi) headers.authorization = `Bearer ${opts.token}`;
    const options = { method: req.method, headers, timeout: 30_000 };
    const onResponse = (up: http.IncomingMessage) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
      up.on('error', () => res.destroy());
    };
    // Core's certificate is issued for its public name, not the internal one.
    const upstream =
      target.protocol === 'https:'
        ? https.request(target, { ...options, rejectUnauthorized: false }, onResponse)
        : http.request(target, options, onResponse);
    upstream.on('timeout', () => upstream.destroy(new Error('timed out')));
    upstream.on('error', (err) => {
      if (res.headersSent) res.destroy();
      else refuse(502, `Home Assistant is not reachable: ${err.message}`);
    });
    res.on('close', () => upstream.destroy());
    upstream.end();
  });

  const wss = new WebSocketServer({ server, path: '/api/websocket' });
  wss.on('connection', (client) => {
    const upstream = new WebSocket(`${opts.supervisorUrl.replace(/^http/, 'ws')}/core/websocket`);
    let authenticated = false;
    // The frontend sends its credentials without waiting to be asked, which can
    // be before the connection behind this one is up.
    const early: string[] = [];
    const forward = (text: string) => {
      if (upstream.readyState === WebSocket.CONNECTING) early.push(text);
      else if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
    };
    upstream.on('open', () => early.splice(0).forEach(forward));
    client.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg: { id?: number; type?: string };
      try {
        msg = JSON.parse(data.toString()) as typeof msg;
      } catch {
        return;
      }
      if (!authenticated) {
        // The page holds a placeholder; the real token is swapped in here.
        authenticated = true;
        forward(JSON.stringify({ type: 'auth', access_token: opts.token }));
      } else if (isReadCommand(msg?.type)) {
        forward(JSON.stringify(msg));
      } else {
        opts.log(`blocked command ${String(msg?.type)}`);
        client.send(JSON.stringify({ id: msg?.id, type: 'result', success: false, error: { code: 'unauthorized', message: BLOCKED } }));
      }
    });
    upstream.on('message', (data, isBinary) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    client.on('close', () => upstream.close());
    client.on('error', () => upstream.close());
    upstream.on('close', () => client.close());
    upstream.on('error', (err) => {
      opts.log(`websocket to Home Assistant failed: ${err.message}`);
      client.close();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      for (const c of wss.clients) c.terminate();
      server.close();
      server.closeAllConnections();
    },
  };
}
