/**
 * Client for the optional Claude Browser add-on (claude-ha-browser), which
 * takes screenshots of the Home Assistant frontend.
 *
 * Both add-ons are in one repository, so the Supervisor gives them host names
 * with the same prefix ("a1b2c3d4-claude-ha" and "a1b2c3d4-claude-ha-browser")
 * and no configuration is needed to find it.
 */
import os from 'node:os';

export interface ScreenshotRequest {
  path: string;
  width?: number;
  height?: number;
  dark?: boolean;
  full_page?: boolean;
}

/** See ShotResult in claude-ha-browser/server/src/browser.ts. */
export interface Screenshot {
  image: string;
  mediaType: string;
  path: string;
  ready: boolean;
  cardErrors: string[];
  consoleErrors: string[];
  dashboards: Array<{ path: string; title: string }>;
  views: Array<{ path: string; title: string }>;
}

const NOT_AVAILABLE =
  'The Claude Browser add-on is not installed or not running. Tell the user they can install "Claude Browser" from the same add-on repository ' +
  'as this one (Settings → Add-ons → Add-on store) and start it, so you can see dashboards yourself. Continue without a screenshot until then.';

/** Longer than the page's own load and settle timeouts together. */
const TIMEOUT_MS = 150_000;

export class BrowserClient {
  constructor(
    private readonly baseUrl = process.env.CLAUDE_HA_BROWSER_URL || `http://${os.hostname()}-browser:8098`,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async screenshot(req: ScreenshotRequest): Promise<Screenshot> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/screenshot`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') throw new Error('The browser took too long to answer.');
      throw new Error(NOT_AVAILABLE);
    }
    const body = (await res.json().catch(() => ({}))) as Screenshot & { error?: string };
    if (!res.ok) throw new Error(body.error ?? `The Claude Browser add-on answered HTTP ${res.status}.`);
    return body;
  }
}
