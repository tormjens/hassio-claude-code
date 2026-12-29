import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserClient, browserAddonSlug } from '../src/browser-client.ts';
import { attachmentIds } from '../src/attachments.ts';

const client = (impl: () => Promise<Response>) => new BrowserClient('http://browser', impl as unknown as typeof fetch);

test('says that the browser add-on is missing when it does not answer', async () => {
  await assert.rejects(client(() => Promise.reject(new TypeError('fetch failed'))).screenshot({ path: '/' }), /not installed or not running/);
});

test('passes on the error from the browser add-on', async () => {
  await assert.rejects(client(async () => Response.json({ error: 'no page at /x' }, { status: 500 })).screenshot({ path: '/x' }), /no page at \/x/);
});

test('screenshots count as files the transcript refers to', () => {
  const file = { id: 'a', name: 's.jpeg', mediaType: 'image/jpeg', size: 1, kind: 'image' as const };
  assert.deepEqual(attachmentIds([{ kind: 'tool_use', images: [file] }, { kind: 'user', attachments: [{ ...file, id: 'b' }] }]), ['a', 'b']);
});

test('knows whether the add-on answers', async () => {
  assert.equal(await client(async () => Response.json({ ok: true })).available(), true);
  assert.equal(await client(() => Promise.reject(new TypeError('fetch failed'))).available(), false);
});

test('derives the slug of the add-on from the host name of this one', () => {
  assert.equal(browserAddonSlug('a1b2c3d4-claude-ha'), 'a1b2c3d4_claude_ha_browser');
  assert.equal(browserAddonSlug('laptop'), undefined);
});
