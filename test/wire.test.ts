/**
 * Wire-level (assembly layer) tests for tool-trace: mount the real apply()
 * against a scripted cordis context and drive tools/pre-execute and
 * tools/post-execute events end to end, including the jsonl store round-trip
 * and the corrupted-line degrade path. Template: dsh-plugin-quota/test/harness.ts.
 * @module test/wire
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, appendFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

interface Listener { event: string; callback: (...args: unknown[]) => unknown }

interface CapturedCommand { name: string; handler: (...args: unknown[]) => unknown }

type Apply = (ctx: unknown, config: Record<string, unknown>) => void;

function cmdLogger() {
  return { info() {}, warn() {}, error() {} };
}

test('mount registers tools-stats, records a completed call, and the ranking shows it', async () => {
  const commands: CapturedCommand[] = [];
  const listeners: Listener[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'tool-trace-wire-'));
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ctx = {
    logger: cmdLogger,
    on(event: string, callback: (...args: unknown[]) => unknown) { listeners.push({ event, callback }); },
    commands: { register(definition: CapturedCommand) { commands.push(definition); } },
  };
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  await Promise.resolve(apply(ctx, { enabled: true, dataDir, captureArgsSize: true }));

  const stats = commands.find((candidate) => candidate.name === 'tools-stats');
  assert.ok(stats, 'tools-stats registered on mount');
  assert.equal(readdirSync(dataDir).length, 0, 'no jsonl before any call');

  const pre = listeners.find((candidate) => candidate.event === 'tools/pre-execute');
  const post = listeners.find((candidate) => candidate.event === 'tools/post-execute');
  assert.ok(pre && post, 'both middleware listeners registered');
  const exec = { rootCallId: 'c1', name: 'read_file', arguments: { q: 'query'.repeat(4) }, agent: { session: { id: 'sess-a' } } };
  pre.callback(exec, () => {});
  await post.callback(exec, { content: 'file body text', isError: false }, () => 'downstream');

  const files = readdirSync(dataDir);
  assert.equal(files.length, 1);
  const line = readFileSync(join(dataDir, files[0]!), 'utf8').trim().split(/\r?\n/)[0]!;
  assert.ok(line.includes('"tool":"read_file"'), `record line: ${line}`);

  const output = stats!.handler() as { kind: string; text: string };
  assert.ok(output.text.includes('read_file'), `ranking names the tool: ${output.text}`);
  assert.ok(output.text.includes('次工具调用'), `header present: ${output.text}`);
});

test('a mid-call crash leaves no record (start without completion is ignored)', async () => {
  const commands: CapturedCommand[] = [];
  const listeners: Listener[] = [];
  const ctx = {
    logger: cmdLogger,
    on(event: string, callback: (...args: unknown[]) => unknown) { listeners.push({ event, callback }); },
    commands: { register(definition: CapturedCommand) { commands.push(definition); } },
  };
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  await Promise.resolve(apply(ctx, { enabled: true, dataDir: mkdtempSync(join(tmpdir(), 'tool-trace-wire-')), captureArgsSize: true }));
  const pre = listeners.find((candidate) => candidate.event === 'tools/pre-execute');
  assert.ok(pre);
  pre.callback({ rootCallId: 'c2', name: 'shell', agent: { session: { id: 's' } } }, () => {});
  const stats = commands.find((candidate) => candidate.name === 'tools-stats');
  const output = stats!.handler() as { text: string };
  assert.ok(output.text.includes('还没有工具调用记录'), `nothing recorded: ${output.text}`);
});

test('corrupt traced lines are skipped with a visible warning', async () => {
  const commands: CapturedCommand[] = [];
  const listeners: Listener[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'tool-trace-wire-'));
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ctx = {
    logger: cmdLogger,
    on(event: string, callback: (...args: unknown[]) => unknown) { listeners.push({ event, callback }); },
    commands: { register(definition: CapturedCommand) { commands.push(definition); } },
  };
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  await Promise.resolve(apply(ctx, { enabled: true, dataDir, captureArgsSize: false }));
  const pre = listeners.find((candidate) => candidate.event === 'tools/pre-execute')!;
  const post = listeners.find((candidate) => candidate.event === 'tools/post-execute')!;
  const exec = { rootCallId: 'c3', name: 'write_file', agent: { session: { id: 's' } } };
  pre.callback(exec, () => {});
  await post.callback(exec, { content: 'ok', isError: false }, () => 'downstream');

  const files = readdirSync(dataDir);
  assert.equal(files.length, 1);
  appendFileSync(join(dataDir, files[0]!), 'not-json\n', 'utf8');
  const stats = commands.find((candidate) => candidate.name === 'tools-stats');
  const output = stats!.handler() as { text: string };
  assert.ok(output.text.includes('1 行损坏被跳过'), `corrupt line surfaced: ${output.text}`);
});

test('disabled config mounts nothing', async () => {
  const ctx = {
    logger: cmdLogger,
    on(_event: string, _callback: never) { assert.fail('listener registered while disabled'); },
    commands: {
      register() { assert.fail('command registered while disabled'); },
    },
  };
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  await Promise.resolve(apply(ctx, { enabled: false }));
});

test('parallel tools sharing one root call are attributed to their own call ids', async () => {
  const commands: CapturedCommand[] = [];
  const listeners: Listener[] = [];
  const dataDir = mkdtempSync(join(tmpdir(), 'tool-trace-wire-'));
  after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ctx = {
    logger: cmdLogger,
    on(event: string, callback: (...args: unknown[]) => unknown) { listeners.push({ event, callback }); },
    commands: { register(definition: CapturedCommand) { commands.push(definition); } },
  };
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  await Promise.resolve(apply(ctx, { enabled: true, dataDir, captureArgsSize: true }));
  const pre = listeners.find((candidate) => candidate.event === 'tools/pre-execute')!;
  const post = listeners.find((candidate) => candidate.event === 'tools/post-execute')!;
  const makeExec = (callId: string, tool: string) => ({
    rootCallId: 'root-p',
    callId,
    name: tool,
    arguments: {},
    agent: { session: { id: 's' } },
  });
  const a = makeExec('t1', 'read_file');
  const b = makeExec('t2', 'write_file');
  const c = makeExec('t3', 'shell');
  const originalNow = Date.now;
  let clock = 1_000;
  Date.now = () => clock;
  try {
    pre.callback(a, () => {});
    clock = 1_010;
    pre.callback(b, () => {});
    clock = 1_030;
    pre.callback(c, () => {});
    clock = 1_060;
    await post.callback(a, { content: 'a', isError: false }, () => 'down');
    clock = 1_080;
    await post.callback(b, { content: 'bb', isError: false }, () => 'down');
    clock = 1_100;
    await post.callback(c, { content: 'ccc', isError: true }, () => 'down');
  } finally {
    Date.now = originalNow;
  }

  const files = readdirSync(dataDir);
  assert.equal(files.length, 1, 'single month file');
  const records = readFileSync(join(dataDir, files[0]!), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as { tool: string; durationMs: number });
  assert.deepEqual(
    records.map(({ tool, durationMs }) => [tool, durationMs]),
    [
      ['read_file', 60],
      ['write_file', 70],
      ['shell', 70],
    ],
    'each parallel tool must keep its own start time and duration',
  );
  const stats = commands.find((candidate) => candidate.name === 'tools-stats');
  const output = stats!.handler() as { text: string };
  assert.ok(output.text.includes('3 次'), `three calls counted: ${output.text}`);
});
