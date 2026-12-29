/**
 * Takes screenshots of the Home Assistant frontend with headless Chromium.
 *
 * One page at a time, and the browser is stopped shortly after the last one:
 * it needs a few hundred MB on a host that is often a Raspberry Pi.
 */
import { chromium, type Browser, type Page } from 'playwright-core';

export interface ShotRequest {
  /** Path in the frontend, e.g. /lovelace/0. */
  path: string;
  width: number;
  height: number;
  dark: boolean;
  /** Extend the picture down to the end of the page. */
  fullPage: boolean;
}

export interface ShotResult {
  /** Base64 JPEG. */
  image: string;
  mediaType: 'image/jpeg';
  /** Where the page ended up, which differs from the request after a redirect. */
  path: string;
  /** False when the page was still loading when the picture was taken. */
  ready: boolean;
  /** Text of error and warning cards on the page. */
  cardErrors: string[];
  /** Errors from the browser console and failed requests. */
  consoleErrors: string[];
  /** The dashboards there are, with the views of the open one. */
  dashboards: Array<{ path: string; title: string }>;
  views: Array<{ path: string; title: string }>;
}

/** What Home Assistant is set up with, so the page renders as it does for the user. */
export interface Locale {
  language?: string;
  timeZone?: string;
}

const IDLE_CLOSE_MS = 30_000;
const LOAD_TIMEOUT_MS = 45_000;
const READY_TIMEOUT_MS = 30_000;
const MAX_PAGE_HEIGHT = 4000;
const MAX_ERRORS = 20;

/** Runs in the page. Walks the shadow DOM, since the whole frontend lives in it. */
function inspectPage() {
  const LOADING = new Set(['HA-INIT-PAGE', 'HASS-LOADING-SCREEN', 'HA-SPINNER', 'HA-CIRCULAR-PROGRESS', 'HA-LAUNCH-SCREEN']);
  const FAILED = new Set(['HUI-ERROR-CARD', 'HUI-WARNING', 'HUI-WARNING-ELEMENT', 'HUI-ERROR-BADGE', 'HUI-ERROR-HEADING-BADGE', 'HASS-ERROR-SCREEN']);
  let loading = false;
  let scrollHeight = 0;
  const cardErrors: string[] = [];
  const views: Array<{ path: string; title: string }> = [];
  const shadowText = (el: Element): string => {
    const parts: string[] = [];
    const visit = (n: Node) => {
      if (n.nodeType === Node.TEXT_NODE) parts.push(n.textContent ?? '');
      if (n instanceof Element && (n.tagName === 'STYLE' || n.tagName === 'SCRIPT')) return;
      if (n instanceof Element && n.shadowRoot) n.shadowRoot.childNodes.forEach(visit);
      n.childNodes.forEach(visit);
    };
    visit(el);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  /** The configuration of the nearest card or row around an element. */
  type Config = { type?: string; entity?: string; error?: string; message?: string; origConfig?: Config };
  const configOf = (el: Element): Config | undefined => {
    for (let n: Element | null = el; n; n = n.parentElement ?? (n.getRootNode() as ShadowRoot).host ?? null) {
      const c = (n as unknown as { _config?: Config })._config;
      if (c && typeof c === 'object') return c;
    }
    return undefined;
  };
  const describe = (el: Element): string => {
    const config = configOf(el);
    const card = config?.origConfig ?? config;
    const where = [card?.type && card.type !== 'error' && `card ${card.type}`, card?.entity && `entity ${card.entity}`];
    return [shadowText(el), config?.error, config?.message, ...where].filter(Boolean).join(' | ') || el.tagName.toLowerCase();
  };
  const walk = (root: Document | ShadowRoot | Element) => {
    for (const el of root.querySelectorAll('*')) {
      const box = el.getBoundingClientRect();
      if (LOADING.has(el.tagName) && box.width > 0 && box.height > 0) loading = true;
      if (el instanceof HTMLImageElement && box.width > 0 && !el.complete && el.loading !== 'lazy') loading = true;
      if (FAILED.has(el.tagName)) {
        const text = describe(el);
        if (!cardErrors.includes(text)) cardErrors.push(text);
      }
      if (el.tagName === 'HA-PANEL-LOVELACE') {
        const config = (el as unknown as { lovelace?: { config?: { views?: Array<{ path?: string; title?: string }> } } }).lovelace?.config;
        const base = location.pathname.split('/')[1];
        config?.views?.forEach((v, i) => views.push({ path: `/${base}/${v.path ?? i}`, title: v.title ?? v.path ?? String(i) }));
      }
      if (box.width > innerWidth / 3) scrollHeight = Math.max(scrollHeight, el.scrollHeight);
      if (el.shadowRoot) walk(el.shadowRoot);
    }
  };
  walk(document);
  type Panel = { component_name: string; url_path: string; title?: string | null };
  const app = document.querySelector('home-assistant') as unknown as { hass?: { panels?: Record<string, Panel> } } | null;
  const panels = app?.hass?.panels;
  return {
    // Without panels the frontend has not connected yet.
    ready: Boolean(panels) && !loading,
    scrollHeight,
    cardErrors,
    views,
    dashboards: Object.values(panels ?? {})
      .filter((p) => p.component_name === 'lovelace')
      .map((p) => ({ path: `/${p.url_path}`, title: p.title ?? p.url_path })),
  };
}

const shoot = (page: Page) => page.screenshot({ type: 'jpeg', quality: 85, animations: 'disabled', timeout: 20_000 });

export class BrowserManager {
  private browser: Browser | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly opts: {
      executablePath: string;
      /** Address of the read-only proxy. */
      baseUrl: () => Promise<string>;
      locale: () => Promise<Locale>;
      log: (line: string) => void;
    },
  ) {}

  /** Take a screenshot once the ones before it are done. */
  screenshot(req: ShotRequest): Promise<ShotResult> {
    if (this.waiting >= 5) return Promise.reject(new Error('Too many screenshots are waiting; try again shortly.'));
    this.waiting++;
    clearTimeout(this.idleTimer);
    const run = this.queue.then(() => this.take(req));
    this.queue = run
      .catch(() => undefined)
      .finally(() => {
        if (--this.waiting === 0) this.idleTimer = setTimeout(() => void this.close(), IDLE_CLOSE_MS).unref();
      });
    return run;
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const browser = this.browser;
    this.browser = undefined;
    await browser?.close().catch(() => undefined);
  }

  private async launch(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    this.browser = await chromium.launch({
      executablePath: this.opts.executablePath,
      // The container has no user namespaces for Chromium's own sandbox; the
      // service runs as an unprivileged user in the add-on's container instead.
      chromiumSandbox: false,
      args: ['--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions'],
      // Leaves out SUPERVISOR_TOKEN.
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' },
    });
    return this.browser;
  }

  private async take(req: ShotRequest): Promise<ShotResult> {
    const [base, locale] = await Promise.all([this.opts.baseUrl(), this.opts.locale()]);
    const browser = await this.launch();
    const context = await browser.newContext({
      viewport: { width: req.width, height: req.height },
      colorScheme: req.dark ? 'dark' : 'light',
      locale: locale.language,
      timezoneId: locale.timeZone,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    try {
      // The proxy adds the real credential, so any value will do here.
      await context.addInitScript(() => {
        localStorage.setItem(
          'hassTokens',
          JSON.stringify({ hassUrl: location.origin, clientId: `${location.origin}/`, access_token: 'proxy', refresh_token: 'proxy', token_type: 'Bearer', expires_in: 1e9, expires: Date.now() + 1e12 }),
        );
      });
      const page = await context.newPage();
      page.setDefaultTimeout(LOAD_TIMEOUT_MS);
      const consoleErrors: string[] = [];
      const note = (line: string) => {
        const text = line.replaceAll(base, '').slice(0, 500);
        if (consoleErrors.length < MAX_ERRORS && !consoleErrors.includes(text)) consoleErrors.push(text);
      };
      page.on('console', (m) => {
        // Failed requests are noted below, with their address. The frontend's
        // own attempt to log an error is a write, which the proxy refuses.
        if (m.type() !== 'error' || /^Failed to load resource|rejection to system log/.test(m.text())) return;
        // text() shows an object as just "Object".
        void Promise.all(m.args().map((a) => a.jsonValue().catch(() => '')))
          .then((args) => note(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') || m.text()))
          .catch(() => undefined);
      });
      // An animation the frontend cut short itself.
      page.on('pageerror', (e) => void (/^Transition was skipped/.test(e.message) || note(e.message)));
      page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
      page.on('response', (r) => {
        if (r.status() >= 400) note(`HTTP ${r.status()} ${r.url()}`);
      });
      page.on('requestfailed', (r) => note(`${r.failure()?.errorText ?? 'failed'} ${r.url()}`));

      const response = await page.goto(base + req.path, { waitUntil: 'domcontentloaded', timeout: LOAD_TIMEOUT_MS });
      if (response?.status() === 404) throw new Error(`Home Assistant has no page at ${req.path}. Open / to see which dashboards there are.`);
      if (response && response.status() >= 400) {
        throw new Error(`Home Assistant answered HTTP ${response.status()} for ${req.path}: ${(await response.text()).slice(0, 200)}`);
      }
      let ready = await this.settle(page);
      let state = await page.evaluate(inspectPage);
      if (req.fullPage && state.scrollHeight > req.height) {
        await page.setViewportSize({ width: req.width, height: Math.min(state.scrollHeight, MAX_PAGE_HEIGHT) });
        ready = await this.settle(page);
        state = await page.evaluate(inspectPage);
      }
      // Requests cut off by closing the page are not errors.
      const errors = [...consoleErrors];
      const image = await shoot(page);
      return {
        image: image.toString('base64'),
        mediaType: 'image/jpeg',
        path: new URL(page.url()).pathname,
        ready,
        cardErrors: state.cardErrors.slice(0, MAX_ERRORS),
        consoleErrors: errors,
        dashboards: state.dashboards,
        views: state.views,
      };
    } finally {
      await context.close().catch(() => undefined);
    }
  }

  /** Wait until nothing is loading and the picture has stopped changing. */
  private async settle(page: Page): Promise<boolean> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    let ready = false;
    while (!ready && Date.now() < deadline) {
      await page.waitForTimeout(300);
      // Navigating away while evaluating throws; the next round looks again.
      ready = await page.evaluate(inspectPage).then((s) => s.ready, () => false);
    }
    if (!ready) return false;
    // The frontend holds back the error for an unknown custom card for two
    // seconds, in case its resource is still loading.
    if ((await page.evaluate(inspectPage)).cardErrors.length) await page.waitForTimeout(2200);
    // Cards fill in after they appear. A page with a live camera never holds
    // still, so give up on that quickly.
    let last = await shoot(page);
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(500);
      const next = await shoot(page);
      if (next.equals(last)) break;
      last = next;
    }
    return page.evaluate(inspectPage).then((s) => s.ready, () => false);
  }
}
