import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { CrashMonitor, redactSecrets, type CrashReport } from '../src/crash.ts';
import { SessionRuntime, type AgentDeps } from '../src/agent.ts';
import { SessionStore, type StoredSession } from '../src/store.ts';

const log = { debug() {}, info() {}, warning() {}, error() {} };

describe('CrashMonitor', () => {
  let dataDir: string;
  const boot = (bootId = 'boot-1') => {
    const m = new CrashMonitor({ dataDir, version: '1.0', log, bootId });
    m.inspectPreviousRun(new SessionStore(dataDir));
    m.markRunning();
    return m;
  };
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-ha-crash-'));
  });
  afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  test('no report after a first start or an orderly shutdown', () => {
    const first = boot();
    assert.equal(first.takeReport(), undefined);
    first.markStopped();
    assert.equal(boot().takeReport(), undefined);
  });

  test('an uncaught exception is reported once, with its stack and without tokens', () => {
    boot().recordError(new Error('bad token sk-ant-oat01-abc_DEF'), 'uncaughtException');
    const next = boot();
    const report = next.takeReport();
    assert.match(report!.summary, /bad token \[redacted\]/);
    assert.match(report!.details, /crash\.test\.ts/);
    assert.doesNotMatch(report!.details, /oat01/);
    assert.equal(next.takeReport(), undefined);
  });

  test('a killed process is reported with the signal from the finish script', () => {
    boot();
    fs.writeFileSync(path.join(dataDir, 'crash', 'exit'), '256 9\n');
    assert.match(boot().takeReport()!.summary, /SIGKILL/);
  });

  test('a host reboot is not a crash', () => {
    boot('boot-1');
    assert.equal(boot('boot-2').takeReport(), undefined);
  });

  test('the report waits through a clean restart until someone chats', () => {
    boot().recordError(new Error('boom'), 'uncaughtException');
    boot().markStopped();
    assert.match(boot().takeReport()!.summary, /boom/);
  });

  test('names the chats that were cut off', () => {
    boot();
    const session = { id: 's1', title: 'Garage lights', updatedAt: Date.now() + 1000, items: [{ kind: 'tool_use', id: 't', ts: 0, name: 'Bash', input: {}, status: 'running' }] };
    fs.writeFileSync(path.join(dataDir, 'sessions', 's1.json'), JSON.stringify(session));
    assert.match(boot().takeReport()!.details, /"Garage lights" \(tool Bash, running\)/);
  });
});

test('redactSecrets covers bearer headers and credential variables', () => {
  assert.equal(redactSecrets('Authorization: Bearer abc.def-1'), 'Authorization: Bearer [redacted]');
  assert.equal(redactSecrets('SUPERVISOR_TOKEN=deadbeef x'), 'SUPERVISOR_TOKEN=[redacted] x');
});

describe('delivering a report', () => {
  function setup(addonCrash?: CrashReport) {
    const session = { id: 's1', title: 'New chat', permissionMode: 'ask', totalCostUsd: 0, items: [], alwaysAllowedTools: [] } as unknown as StoredSession;
    const sent: SDKUserMessage[] = [];
    const processes: Array<{ options: Options; die: (err: Error) => void }> = [];
    const deps = {
      config: { idleSleepMinutes: 0, configDir: '/tmp', model: '', version: 'test' },
      store: { appendItem: (_id: string, item: never) => session.items.push(item), touch() {}, summary: () => ({}) },
      log,
      audit: { write() {} },
      mcpServersFactory: () => ({}),
      readOnlyTools: new Set<string>(),
      hooksFactory: () => ({}),
      systemPromptAppend: '',
      credentialEnv: { set: {}, unset: [] },
      takeCrashReport: () => {
        const r = addonCrash;
        addonCrash = undefined;
        return r;
      },
      query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
        void (async () => {
          for await (const m of prompt) sent.push(m);
        })();
        const died = new Promise<never>((_, die) => processes.push({ options, die }));
        return { close() {}, [Symbol.asyncIterator]: () => ({ next: () => died }) };
      },
    } as unknown as AgentDeps;
    return { rt: new SessionRuntime(session, deps), session, sent, processes };
  }
  const settle = () => new Promise<void>((r) => setImmediate(r));
  const contentOf = (m: SDKUserMessage) => m.message.content;

  test('the first message carries the add-on report, later ones do not', async () => {
    const { rt, session, sent } = setup({ summary: 'It crashed', details: 'the stack' });
    await rt.send('hello');
    await rt.send('again');
    await settle();
    const [report, text] = contentOf(sent[0]) as Array<{ text: string }>;
    assert.match(report.text, /the stack/);
    assert.equal(text.text, 'hello');
    assert.equal(contentOf(sent[1]), 'again');
    assert.deepEqual(session.items.map((i) => i.kind), ['system', 'user', 'user']);
  });

  test('a slash command is sent alone and leaves the report for the next message', async () => {
    const { rt, sent } = setup({ summary: 'It crashed', details: 'the stack' });
    await rt.send('/compact');
    await rt.send('hello');
    await settle();
    assert.equal(contentOf(sent[0]), '/compact');
    assert.ok(Array.isArray(contentOf(sent[1])));
  });

  test('a dead Claude Code process is reported in the same chat with its stderr', async () => {
    const { rt, sent, processes } = setup();
    await rt.send('one');
    processes[0].options.stderr!('fatal: out of memory\n');
    processes[0].die(new Error('Claude Code process terminated by signal SIGKILL'));
    await settle();
    await rt.send('two');
    await settle();
    const [report] = contentOf(sent[1]) as Array<{ text: string }>;
    assert.match(report.text, /SIGKILL[\s\S]*fatal: out of memory/);
  });
});
