/** Validation of a screenshot request from the Claude add-on. */
import type { ShotRequest } from './browser.js';

const clamp = (v: unknown, fallback: number, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : fallback;

export function parseShotRequest(body: unknown): ShotRequest {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const path = typeof b.path === 'string' && b.path ? b.path : '/';
  // The path is appended to the proxy's address, so it must not change the host.
  if (!/^\/(?![/\\])/.test(path) || new URL(path, 'http://ha').origin !== 'http://ha') {
    throw new Error('path must be a path in Home Assistant that starts with a single "/", such as /lovelace/0');
  }
  return {
    path,
    width: clamp(b.width, 1280, 320, 1920),
    height: clamp(b.height, 800, 320, 2000),
    dark: b.dark === true,
    fullPage: b.full_page === true,
  };
}
