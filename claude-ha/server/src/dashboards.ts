/**
 * Editing dashboards made in the Home Assistant UI.
 *
 * They live in .storage, which must not be edited by hand while Core runs, so
 * this goes through the same WebSocket commands as the UI's own editor. That
 * API only replaces a whole dashboard. To keep edits small and safe, changes
 * are given as JSON Patch operations on the version that was read, and the
 * dashboard as it was is kept for undo, since git checkpoints do not cover it.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HaApiError, type HaClient } from './ha-client.js';

type Json = Record<string, unknown>;

export interface DashboardInfo {
  url_path: string;
  title: string;
  /** Only "storage" dashboards can be edited here; "yaml" ones are files. */
  mode: string;
  filename?: string;
}

/** A subset of JSON Patch (RFC 6902). */
export interface DashboardEdit {
  op: 'add' | 'replace' | 'remove' | 'move';
  path: string;
  from?: string;
  value?: unknown;
}

interface Backup {
  ts: number;
  config: Json;
  /** Revision that the edit produced, to notice changes made since. */
  after: string;
}

const DEFAULT = 'lovelace';
const MAX_BACKUPS = 10;

export function revisionOf(config: unknown): string {
  return createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12);
}

function parsePointer(pointer: string): string[] {
  if (!pointer.startsWith('/')) throw new Error(`"${pointer}" is not a JSON Pointer; it must start with "/", for example /views/0/cards/2`);
  const keys = pointer.slice(1).split('/').map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (keys.includes('__proto__')) throw new Error(`"${pointer}" is not a valid path`);
  return keys;
}

function arrayIndex(key: string, max: number, pointer: string): number {
  const i = /^(0|[1-9]\d*)$/.test(key) ? Number(key) : NaN;
  if (!(i <= max)) throw new Error(`${pointer}: there is no position ${key} in this list (the last one is ${max})`);
  return i;
}

/** The value at a JSON Pointer; the whole document for "". */
export function valueAt(root: unknown, pointer: string): unknown {
  let node = root;
  for (const key of pointer === '' ? [] : parsePointer(pointer)) {
    if (Array.isArray(node)) node = node[arrayIndex(key, node.length - 1, pointer)];
    else if (node && typeof node === 'object' && Object.hasOwn(node, key)) node = (node as Json)[key];
    else throw new Error(`${pointer} does not exist: there is no "${key}"`);
  }
  return node;
}

/** Apply edits in order to a copy. Throws, changing nothing, if one does not fit. */
export function applyEdits(config: Json, edits: DashboardEdit[]): Json {
  const root = structuredClone(config);
  const locate = (pointer: string) => {
    const keys = parsePointer(pointer);
    const parent = valueAt(root, pointer.slice(0, pointer.lastIndexOf('/')));
    if (!parent || typeof parent !== 'object') throw new Error(`${pointer} does not exist: its parent is not a list or object`);
    return { parent: parent as Json | unknown[], key: keys.at(-1)! };
  };
  const remove = (pointer: string): unknown => {
    const value = valueAt(root, pointer);
    const { parent, key } = locate(pointer);
    if (Array.isArray(parent)) parent.splice(Number(key), 1);
    else delete parent[key];
    return value;
  };
  const add = (pointer: string, value: unknown) => {
    const { parent, key } = locate(pointer);
    if (!Array.isArray(parent)) parent[key] = value;
    else parent.splice(key === '-' ? parent.length : arrayIndex(key, parent.length, pointer), 0, value);
  };
  for (const edit of edits) {
    if ((edit.op === 'add' || edit.op === 'replace') && edit.value === undefined) throw new Error(`${edit.op} ${edit.path} needs a value`);
    if (edit.op === 'add') add(edit.path, structuredClone(edit.value));
    else if (edit.op === 'remove') remove(edit.path);
    else if (edit.op === 'move') {
      if (!edit.from) throw new Error(`move ${edit.path} needs "from"`);
      if (edit.path.startsWith(`${edit.from}/`)) throw new Error(`cannot move ${edit.from} into itself`);
      add(edit.path, remove(edit.from));
    } else {
      valueAt(root, edit.path);
      const { parent, key } = locate(edit.path);
      (parent as Json)[key] = structuredClone(edit.value);
    }
  }
  return root;
}

const isObject = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Home Assistant saves anything, so catch what would leave the dashboard blank. */
export function checkConfig(config: Json): void {
  if (isObject(config.strategy)) return;
  if (!Array.isArray(config.views)) throw new Error('The result has no list of views');
  config.views.forEach((view: unknown, v) => {
    if (!isObject(view)) throw new Error(`/views/${v} is not an object`);
    const lists: Array<[string, unknown]> = [[`/views/${v}/cards`, view.cards], [`/views/${v}/sections`, view.sections]];
    if (Array.isArray(view.sections)) {
      view.sections.forEach((s: unknown, i) => lists.push([`/views/${v}/sections/${i}/cards`, isObject(s) ? s.cards : undefined]));
    }
    for (const [where, list] of lists) {
      if (list === undefined) continue;
      if (!Array.isArray(list) || !list.every(isObject)) throw new Error(`${where} must be a list of objects`);
      if (where.endsWith('/cards')) {
        const bad = list.findIndex((c) => typeof c.type !== 'string');
        if (bad >= 0) throw new Error(`${where}/${bad} has no card type`);
      }
    }
  });
}

/** What is where in a dashboard too large to return whole. */
export function outline(config: Json): unknown {
  const cards = (list: unknown, base: string) =>
    Array.isArray(list) ? list.map((c: Json, i) => `${base}/cards/${i}: ${[c?.type, c?.title ?? c?.name ?? c?.heading, c?.entity].filter(Boolean).join(', ')}`) : [];
  const views = Array.isArray(config.views) ? (config.views as Json[]) : [];
  return views.map((view, v) => ({
    pointer: `/views/${v}`,
    title: view.title,
    path: view.path,
    cards: [
      ...cards(view.cards, `/views/${v}`),
      ...(Array.isArray(view.sections) ? (view.sections as Json[]).flatMap((s, i) => cards(s?.cards, `/views/${v}/sections/${i}`)) : []),
    ],
  }));
}

export class Dashboards {
  private readonly dir: string;
  /** Edits run one at a time: chats share the dashboards and their backups. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly ha: Pick<HaClient, 'wsCommands'>,
    dataDir: string,
  ) {
    this.dir = path.join(dataDir, 'dashboards');
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async list(): Promise<DashboardInfo[]> {
    const [items] = await this.ha.wsCommands<DashboardInfo[]>([{ type: 'lovelace/dashboards/list' }]);
    const out = items.map(({ url_path, title, mode, filename }) => ({ url_path, title, mode, ...(filename ? { filename } : {}) }));
    if (!out.some((d) => d.url_path === DEFAULT)) out.unshift(await this.defaultInfo());
    return out;
  }

  /**
   * The default dashboard is not always in the list. Older versions of Core tell
   * in its panel whether it is a YAML one; newer ones list it when it is.
   */
  private async defaultInfo(): Promise<DashboardInfo> {
    const [panels] = await this.ha.wsCommands<Record<string, { config?: { mode?: string } | null }>>([{ type: 'get_panels' }]);
    return { url_path: DEFAULT, title: 'Default dashboard', mode: panels[DEFAULT]?.config?.mode ?? 'storage' };
  }

  /** The address to use for a dashboard, as the commands want it. */
  private async find(urlPath: string): Promise<{ info: DashboardInfo; target: { url_path: string | null } }> {
    const [items] = await this.ha.wsCommands<DashboardInfo[]>([{ type: 'lovelace/dashboards/list' }]);
    const wanted = urlPath.replace(/^\/+|\/.*$/g, '') || DEFAULT;
    const listed = items.find((d) => d.url_path === wanted);
    if (listed) return { info: listed, target: { url_path: wanted } };
    if (wanted === DEFAULT) return { info: await this.defaultInfo(), target: { url_path: null } };
    throw new Error(`There is no dashboard "${wanted}". Existing ones: ${items.map((d) => d.url_path).join(', ') || 'none'}`);
  }

  private async load(target: { url_path: string | null }): Promise<Json> {
    try {
      const [config] = await this.ha.wsCommands<Json>([{ type: 'lovelace/config', ...target }]);
      return config;
    } catch (err) {
      if (err instanceof HaApiError && err.message.startsWith('config_not_found')) {
        throw new Error(
          'Home Assistant generates this dashboard automatically, so it has no configuration to read or edit. The user can make it editable by opening it, choosing Edit dashboard and taking control.',
        );
      }
      throw err;
    }
  }

  async read(urlPath: string): Promise<{ info: DashboardInfo; revision: string; config: Json }> {
    const { info, config } = await this.open(urlPath);
    return { info, revision: revisionOf(config), config };
  }

  private async open(urlPath: string) {
    const { info, target } = await this.find(urlPath);
    // Not for reading either: Core returns YAML with every !secret filled in.
    if (info.mode !== 'storage') {
      throw new Error(`"${info.url_path}" is a YAML dashboard. Use its file instead${info.filename ? `: ${info.filename}` : ''}.`);
    }
    return { info, target, config: await this.load(target) };
  }

  edit(urlPath: string, revision: string, edits: DashboardEdit[]): Promise<{ url_path: string; revision: string }> {
    return this.exclusive(async () => {
      const { info, target, config } = await this.open(urlPath);
      if (revisionOf(config) !== revision) {
        throw new Error('The dashboard has changed since you read it. Read it again and redo the edit on the current version.');
      }
      const next = applyEdits(config, edits);
      checkConfig(next);
      const after = revisionOf(next);
      if (after === revision) throw new Error('These edits change nothing.');
      const backups = await this.backups(info.url_path);
      // Written first: without a way back, the edit should not happen.
      await this.writeBackups(info.url_path, [...backups, { ts: Date.now(), config, after }]);
      try {
        await this.ha.wsCommands([{ type: 'lovelace/config/save', ...target, config: next }]);
      } catch (err) {
        await this.writeBackups(info.url_path, backups);
        throw err;
      }
      return { url_path: info.url_path, revision: after };
    });
  }

  /** Put back the dashboard as it was before the latest edit. */
  undo(urlPath: string, overwriteNewer = false): Promise<{ url_path: string; revision: string; editedAt: string; earlierEdits: number }> {
    return this.exclusive(async () => {
      const { info, target, config } = await this.open(urlPath);
      const backups = await this.backups(info.url_path);
      const last = backups.pop();
      if (!last) throw new Error('There is no edit to undo on this dashboard.');
      if (revisionOf(config) !== last.after && !overwriteNewer) {
        throw new Error('The dashboard was changed after your latest edit, probably by the user. Undoing would lose that too. Ask the user, then set overwrite_newer if they agree.');
      }
      await this.ha.wsCommands([{ type: 'lovelace/config/save', ...target, config: last.config }]);
      await this.writeBackups(info.url_path, backups);
      return { url_path: info.url_path, revision: revisionOf(last.config), editedAt: new Date(last.ts).toISOString(), earlierEdits: backups.length };
    });
  }

  private file(urlPath: string): string {
    return path.join(this.dir, `${encodeURIComponent(urlPath)}.json`);
  }

  private async backups(urlPath: string): Promise<Backup[]> {
    try {
      return JSON.parse(await fs.readFile(this.file(urlPath), 'utf8')) as Backup[];
    } catch {
      return [];
    }
  }

  private async writeBackups(urlPath: string, backups: Backup[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    const file = this.file(urlPath);
    await fs.writeFile(`${file}.tmp`, JSON.stringify(backups.slice(-MAX_BACKUPS)));
    await fs.rename(`${file}.tmp`, file);
  }
}
