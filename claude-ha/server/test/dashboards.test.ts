import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, checkConfig, Dashboards, valueAt } from '../src/dashboards.ts';
import { HaApiError, type HaClient } from '../src/ha-client.ts';

const sample = () => ({ views: [{ title: 'Home', cards: [{ type: 'a' }, { type: 'b' }, { type: 'c' }] }] });
const types = (c: Record<string, unknown>) => (valueAt(c, '/views/0/cards') as Array<{ type: string }>).map((x) => x.type).join('');

describe('applyEdits', () => {
  test('adds, replaces, removes and moves without touching the original', () => {
    const before = sample();
    const after = applyEdits(before, [
      { op: 'add', path: '/views/0/cards/-', value: { type: 'd' } },
      { op: 'add', path: '/views/0/cards/0', value: { type: 'x' } },
      { op: 'replace', path: '/views/0/cards/1', value: { type: 'y' } },
      { op: 'remove', path: '/views/0/cards/2' },
      { op: 'move', from: '/views/0/cards/0', path: '/views/0/cards/2' },
      { op: 'add', path: '/views/0/icon', value: 'mdi:home' },
    ]);
    assert.equal(types(after), 'ycxd');
    assert.equal(valueAt(after, '/views/0/icon'), 'mdi:home');
    assert.deepEqual(before, sample());
  });

  test('refuses paths that do not exist', () => {
    for (const edit of [
      { op: 'replace', path: '/views/0/cards/3', value: {} },
      { op: 'replace', path: '/views/0/icon', value: '' },
      { op: 'remove', path: '/views/1' },
      { op: 'add', path: '/views/0/cards/9', value: {} },
      { op: 'add', path: '/views/x/cards', value: [] },
      { op: 'add', path: 'views/0', value: {} },
      { op: 'add', path: '/__proto__/x', value: 1 },
      { op: 'add', path: '/views/0/icon' },
      { op: 'move', from: '/views/0', path: '/views/0/cards/0' },
    ] as const) {
      assert.throws(() => applyEdits(sample(), [edit]), JSON.stringify(edit));
    }
  });
});

test('checkConfig catches what would break the page', () => {
  checkConfig(sample());
  checkConfig({ strategy: { type: 'home' } });
  checkConfig({ views: [{ sections: [{ type: 'grid', cards: [{ type: 'tile' }] }] }] });
  assert.throws(() => checkConfig({}), /no list of views/);
  assert.throws(() => checkConfig({ views: [{ cards: [{ entity: 'light.a' }] }] }), /\/views\/0\/cards\/0 has no card type/);
  assert.throws(() => checkConfig({ views: [{ sections: [{ cards: [{}] }] }] }), /sections\/0\/cards\/0/);
});

describe('Dashboards', () => {
  let dataDir: string;
  let stored: Record<string, Record<string, unknown>>;
  let failSave = false;
  let defaultMode: string;
  let dashboards: Dashboards;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ha-dash-'));
    stored = { 'my-home': sample() };
    failSave = false;
    defaultMode = 'storage';
    const wsCommands = async ([c]: Array<Record<string, unknown>>) => {
      const key = String(c.url_path);
      if (c.type === 'lovelace/dashboards/list') {
        return [[{ url_path: 'my-home', title: 'Home', mode: 'storage' }, { url_path: 'files', title: 'F', mode: 'yaml', filename: 'f.yaml' }]];
      }
      if (c.type === 'get_panels') return [{ lovelace: { config: { mode: defaultMode } } }];
      if (c.type === 'lovelace/config/save') {
        if (failSave) throw new HaApiError('error: nope', 400);
        stored[key] = c.config as Record<string, unknown>;
        return [null];
      }
      if (!stored[key]) throw new HaApiError('config_not_found: No config found.', 400);
      return [stored[key]];
    };
    dashboards = new Dashboards({ wsCommands } as unknown as HaClient, dataDir);
  });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  test('edits, then undoes step by step', async () => {
    const { revision } = await dashboards.read('/my-home/0');
    const first = await dashboards.edit('my-home', revision, [{ op: 'remove', path: '/views/0/cards/0' }]);
    await dashboards.edit('my-home', first.revision, [{ op: 'remove', path: '/views/0/cards/0' }]);
    assert.equal(types(stored['my-home']), 'c');
    assert.equal((await dashboards.undo('my-home')).earlierEdits, 1);
    assert.equal(types(stored['my-home']), 'bc');
    await dashboards.undo('my-home');
    assert.deepEqual(stored['my-home'], sample());
    await assert.rejects(dashboards.undo('my-home'), /no edit to undo/);
  });

  test('does not overwrite what the user changed meanwhile', async () => {
    const { revision } = await dashboards.read('my-home');
    stored['my-home'] = { views: [] };
    await assert.rejects(dashboards.edit('my-home', revision, [{ op: 'remove', path: '/views/0' }]), /has changed since/);
    const now = await dashboards.read('my-home');
    await dashboards.edit('my-home', now.revision, [{ op: 'add', path: '/title', value: 'x' }]);
    stored['my-home'] = { views: [{ title: 'by the user' }] };
    await assert.rejects(dashboards.undo('my-home'), /changed after your latest edit/);
    await dashboards.undo('my-home', true);
    assert.deepEqual(stored['my-home'], { views: [] });
  });

  test('a failed save leaves nothing to undo', async () => {
    const { revision } = await dashboards.read('my-home');
    failSave = true;
    await assert.rejects(dashboards.edit('my-home', revision, [{ op: 'remove', path: '/views/0' }]), /nope/);
    await assert.rejects(dashboards.undo('my-home'), /no edit to undo/);
  });

  test('explains YAML, generated and unknown dashboards', async () => {
    await assert.rejects(dashboards.edit('files', 'x', []), /YAML dashboard.*f\.yaml/);
    await assert.rejects(dashboards.read('files'), /YAML dashboard/);
    await assert.rejects(dashboards.read('lovelace'), /generates this dashboard automatically/);
    defaultMode = 'yaml';
    stored['null'] = { views: [], secret: 'filled in' };
    await assert.rejects(dashboards.read('lovelace'), /YAML dashboard/);
    await assert.rejects(dashboards.read('nope'), /Existing ones: my-home, files/);
  });
});
