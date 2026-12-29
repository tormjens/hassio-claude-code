import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrowserClient } from '../src/browser-client.ts';
import { attachmentIds } from '../src/attachments.ts';

const client = (impl: () => Promise<Response>) => new BrowserClient('http://browser', impl as unknown as typeof fetch);

test('explains how to get the browser add-on when it does not answer', async () => {
  await assert.rejects(client(() => Promise.reject(new TypeError('fetch failed'))).screenshot({ path: '/' }), /install "Claude Browser"/);
});

test('passes on the error from the browser add-on', async () => {
  await assert.rejects(client(async () => Response.json({ error: 'no page at /x' }, { status: 500 })).screenshot({ path: '/x' }), /no page at \/x/);
});

test('screenshots count as files the transcript refers to', () => {
  const file = { id: 'a', name: 's.jpeg', mediaType: 'image/jpeg', size: 1, kind: 'image' as const };
  assert.deepEqual(attachmentIds([{ kind: 'tool_use', images: [file] }, { kind: 'user', attachments: [{ ...file, id: 'b' }] }]), ['a', 'b']);
});
