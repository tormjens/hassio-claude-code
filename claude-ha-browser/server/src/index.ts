/**
 * Entry point: a small HTTP service on the internal add-on network.
 *
 *   GET  /health       is the add-on there, and which version
 *   POST /screenshot   {path, width, height, dark, full_page} -> ShotResult
 *
 * Only the Claude add-on may call it. Screenshots show the user's home, and
 * every add-on shares the network this listens on.
 */
import dns from 'node:dns/promises';
import http from 'node:http';
import os from 'node:os';
import { BrowserManager, type Locale } from './browser.js';
import { startProxy } from './proxy.js';
import { parseShotRequest } from './request.js';

const port = Number(process.env.CLAUDE_BROWSER_PORT || 8098);
const version = process.env.CLAUDE_BROWSER_VERSION || 'dev';
const supervisorUrl = process.env.SUPERVISOR_URL || 'http://supervisor';
const token = process.env.SUPERVISOR_TOKEN ?? '';
/** Both add-ons come from one repository, so their host names share its prefix. */
const clientHost = process.env.CLAUDE_BROWSER_CLIENT || os.hostname().replace(/-browser$/, '');

const log = (line: string) => process.stdout.write(`[${new Date().toISOString()}] ${line}\n`);

async function supervisor<T>(path: string): Promise<T> {
  const res = await fetch(supervisorUrl + path, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Home Assistant answered ${res.status} for ${path}`);
  return (await res.json()) as T;
}

/** Core's port and TLS are the user's choice. */
async function coreUrl(): Promise<string> {
  if (process.env.CLAUDE_BROWSER_CORE_URL) return process.env.CLAUDE_BROWSER_CORE_URL;
  const { data } = await supervisor<{ data: { port?: number; ssl?: boolean } }>('/core/info');
  return `${data.ssl ? 'https' : 'http'}://homeassistant:${data.port ?? 8123}`;
}

let proxy: ReturnType<typeof startProxy> | undefined;
/** Started on first use, so Core need not be up before this add-on; retried if that failed. */
async function proxyUrl(): Promise<string> {
  proxy ??= coreUrl().then((core) => startProxy({ coreUrl: core, supervisorUrl, token, log }));
  try {
    return (await proxy).url;
  } catch (err) {
    proxy = undefined;
    throw err;
  }
}

async function locale(): Promise<Locale> {
  try {
    const c = await supervisor<{ language?: string; time_zone?: string }>('/core/api/config');
    return { language: c.language, timeZone: c.time_zone };
  } catch {
    return {};
  }
}

const browser = new BrowserManager({
  executablePath: process.env.CLAUDE_BROWSER_CHROMIUM || '/usr/bin/chromium',
  baseUrl: proxyUrl,
  locale,
  log,
});

const plainIp = (ip = '') => ip.replace(/^::ffff:/, '');

async function isAllowed(req: http.IncomingMessage): Promise<boolean> {
  const ip = plainIp(req.socket.remoteAddress);
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const known = await dns.lookup(clientHost, { all: true }).catch(() => []);
  return known.some((a) => plainIp(a.address) === ip);
}

const server = http.createServer(async (req, res) => {
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (!(await isAllowed(req))) {
      log(`refused a request from ${req.socket.remoteAddress}`);
      reply(403, { error: `Only the Claude add-on (${clientHost}) may use this service.` });
    } else if (req.method === 'GET' && req.url === '/health') {
      reply(200, { ok: true, version });
    } else if (req.method === 'POST' && req.url === '/screenshot') {
      let raw = '';
      for await (const chunk of req) {
        raw += String(chunk);
        if (raw.length > 10_000) throw new Error('Request too large');
      }
      const shot = parseShotRequest(JSON.parse(raw || '{}'));
      const started = Date.now();
      const result = await browser.screenshot(shot);
      log(`screenshot of ${result.path} at ${shot.width}x${shot.height} in ${Date.now() - started} ms`);
      reply(200, result);
    } else {
      reply(404, { error: 'Not found' });
    }
  } catch (err) {
    const message = (err as Error).message.split('\n')[0];
    log(`request failed: ${message}`);
    reply(500, { error: message });
  }
});

server.listen(port, () => {
  log(`Claude Browser ${version} listening on :${port} for ${clientHost}`);
  if (!token) log('SUPERVISOR_TOKEN is not set: pages will not load');
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    setTimeout(() => process.exit(0), 2500).unref();
    void browser.close().finally(() => process.exit(0));
  });
}
