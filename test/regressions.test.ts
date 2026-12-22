import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { aggregate } from '../src/stats.ts';
import type { TraceRecord } from '../src/stats.ts';
import { parseRecordLine } from '../src/trace-line.ts';

type Apply = (ctx: unknown, config: Record<string, unknown>) => void;
type Command = { name: string; handler: (args?: { rawInput?: string }) => unknown };
type Listener = { event: string; callback: (...args: unknown[]) => unknown };

function logger() { return { info() {}, warn() {}, error() {} }; }
function harness() {
  const commands: Command[] = [];
  const listeners: Listener[] = [];
  const ctx = {
    logger,
    on(event: string, callback: (...args: unknown[]) => unknown) { listeners.push({ event, callback }); },
    commands: { register(definition: Command) { commands.push(definition); } },
  };
  return { ctx, commands, listeners };
}
async function mount(dataDir: string, captureArgsSize = true) {
  const h = harness();
  const { apply } = (await import('../src/plugin.ts')) as unknown as { apply: Apply };
  apply(h.ctx, { enabled: true, dataDir, captureArgsSize });
  return h;
}

const baseRecord = { v: 1, sessionId: 's1', at: '2026-09-28T01:00:00.000Z', tool: 'bash', durationMs: 100, argChars: 10, resultChars: 20, isError: false };

test('expandHome only expands bare ~ and ~/ or ~\\ paths', async () => {
  const { expandHome } = await import('../src/plugin.ts');
  assert.equal(expandHome('~foo'), '~foo');
  assert.equal(expandHome('~foo/bar'), '~foo/bar');
  assert.equal(expandHome('~'), homedir());
  assert.equal(expandHome('~/x'), join(homedir(), 'x'));
  assert.equal(expandHome('~\\x'), join(homedir(), 'x'));
});

test('blocked dataDir returns a clean error from /tools-stats instead of throwing ENOTDIR', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tool-trace-reg-'));
  const blocked = join(root, 'blocked.bin');
  writeFileSync(blocked, 'not a directory', 'utf8');
  try {
    const { TraceStore } = await import('../src/plugin.ts');
    assert.throws(() => new TraceStore(blocked).readAll(), /dataDir 不是目录/);
    const { commands } = await mount(blocked);
    const cmd = commands.find((c) => c.name === 'tools-stats')!;
    const result = cmd.handler() as { kind: string; text: string };
    assert.equal(result.kind, 'error');
    assert.ok(result.text.includes('读取工具追踪失败'));
    assert.ok(result.text.includes('dataDir 不是目录'));
    assert.ok(!result.text.includes('ENOTDIR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a directory named like a monthly trace file is skipped without EISDIR', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-trace-reg-'));
  try {
    const { TraceStore } = await import('../src/plugin.ts');
    const store = new TraceStore(dir);
    store.append(baseRecord as TraceRecord);
    mkdirSync(join(dir, 'tool-trace-2026-01.jsonl'));
    const all = store.readAll();
    assert.equal(all.records.length, 1);
    assert.equal(all.skipped, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-finite or negative size fields are rejected and never poison averages', () => {
  assert.equal(parseRecordLine(JSON.stringify({ ...baseRecord, argChars: -1 })), null);
  assert.equal(parseRecordLine(JSON.stringify({ ...baseRecord, resultChars: -1 })), null);
  assert.equal(parseRecordLine(JSON.stringify({ ...baseRecord, argChars: 1e999 })), null);
  assert.equal(parseRecordLine(JSON.stringify({ ...baseRecord, turn: '1' })), null);
  assert.ok(parseRecordLine(JSON.stringify(baseRecord)));
  const agg = aggregate([{ ...baseRecord, argChars: Number.POSITIVE_INFINITY, resultChars: -10 } as unknown as TraceRecord]);
  assert.ok(Number.isFinite(agg.tools[0]!.avgArgChars));
  assert.ok(Number.isFinite(agg.tools[0]!.avgResultChars));
  assert.equal(agg.tools[0]!.avgArgChars, 0);
  assert.equal(agg.tools[0]!.avgResultChars, 0);
});

test('unserializable arguments never break tools/pre-execute; argChars records 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-trace-reg-'));
  try {
    const { commands, listeners } = await mount(dir);
    const pre = listeners.find((l) => l.event === 'tools/pre-execute')!;
    const post = listeners.find((l) => l.event === 'tools/post-execute')!;
    const args: Record<string, unknown> = {};
    args.self = args;
    const exec = { rootCallId: 'c1', callId: 't1', name: 'shell', arguments: args, agent: { session: { id: 's' } } };
    let downstreamRan = false;
    assert.doesNotThrow(() => pre.callback(exec, () => { downstreamRan = true; }));
    assert.equal(downstreamRan, true);
    await post.callback(exec, { content: 'ok', isError: false }, () => 'down');
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const line = readFileSync(join(dir, files[0]!), 'utf8').trim();
    const parsed = JSON.parse(line) as { argChars: number; tool: string };
    assert.equal(parsed.tool, 'shell');
    assert.equal(parsed.argChars, 0);
    const stats = commands.find((c) => c.name === 'tools-stats')!;
    const out = stats.handler() as { kind: string; text: string };
    assert.equal(out.kind, 'success');
    assert.ok(out.text.includes('shell'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/tools-stats rejects extra arguments instead of silently ignoring them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-trace-reg-'));
  try {
    const { commands } = await mount(dir);
    const cmd = commands.find((c) => c.name === 'tools-stats')!;
    const result = cmd.handler({ rawInput: 'foo' }) as { kind: string; text: string };
    assert.equal(result.kind, 'error');
    assert.equal(result.text, '用法：/tools-stats（不接受参数）');
    const ok = cmd.handler() as { kind: string };
    assert.equal(ok.kind, 'success');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});