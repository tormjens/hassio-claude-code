/** When to suggest the optional Claude Browser add-on. */
import type { TranscriptItem } from '../../../server/src/protocol';

const ABOUT_DASHBOARDS = /dashboard|dashbord|lovelace|tableaux? de bord/i;

/** Whether a chat is about dashboards: the user said so, or Claude worked on one. */
export function isAboutDashboards(items: TranscriptItem[]): boolean {
  return items.some((i) => {
    if (i.kind === 'user') return ABOUT_DASHBOARDS.test(i.text);
    if (i.kind !== 'tool_use') return false;
    if (/ha_screenshot$|_dashboard(_edit)?$/.test(i.name)) return true;
    const file = (i.input as { file_path?: unknown } | null)?.file_path;
    return typeof file === 'string' && ABOUT_DASHBOARDS.test(file);
  });
}

const DISMISSED_KEY = 'claude-ha.browserTipDismissed';

// Storage can be unavailable in an embedded frame; the tip then returns on reload.
export function isTipDismissed(): boolean {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function rememberTipDismissed(): void {
  try {
    localStorage.setItem(DISMISSED_KEY, '1');
  } catch {
    /* unavailable */
  }
}
