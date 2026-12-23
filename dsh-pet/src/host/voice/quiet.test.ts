/**
 * 免打扰判定（src/host/voice/quiet.ts）的行为测试：进程列表由用例注入，不起真实子进程。
 */
import assert from 'node:assert/strict';
import type { execFile } from 'node:child_process';
import { test } from 'node:test';
import { createQuietCheck } from './quiet.ts';

const EDITING = '"JianyingPro.exe","47436","Console","1","16,436 K"\r\n';

/** 假的 tasklist：按次记录调用，应答由 `reply` 现取。 */
function fake(reply: () => { error?: Error; stdout?: string }) {
  const calls: Array<{ file: string; args: readonly string[]; options: { windowsHide?: boolean } }> = [];
  const execute = ((file: string, args: string[], options: object, done: (e: Error | null, out: string) => void) => {
    calls.push({ file, args, options });
    const { error, stdout } = reply();
    setImmediate(() => done(error ?? null, stdout ?? ''));
  }) as unknown as typeof execFile;
  return { calls, execute };
}

test('剪映在运行：静音；只查剪映这一个进程，且不弹窗口', async () => {
  const { calls, execute } = fake(() => ({ stdout: EDITING }));
  assert.equal(await createQuietCheck({ execute })(), true);
  assert.match(calls[0].file, /System32\\tasklist\.exe$/i);
  assert.ok(calls[0].args.includes('IMAGENAME eq JianyingPro.exe'));
  assert.equal(calls[0].options.windowsHide, true);
});

test('没有匹配的进程，或只剩托盘进程：照常出声', async () => {
  for (const stdout of [
    '信息: 没有运行的任务匹配指定标准。\r\n',
    '"JianyingProTray.exe","1","Console","1","1 K"\r\n',
  ]) {
    const { execute } = fake(() => ({ stdout }));
    assert.equal(await createQuietCheck({ execute })(), false);
  }
});

test('短时间内的多次询问共用一次查询，过期后重查，关掉剪映就恢复出声', async () => {
  let clock = 1_000;
  let stdout = EDITING;
  const { calls, execute } = fake(() => ({ stdout }));
  const isQuiet = createQuietCheck({ execute, now: () => clock });
  assert.deepEqual(await Promise.all([isQuiet(), isQuiet()]), [true, true]);
  assert.equal(calls.length, 1, '并发询问只查一次');
  stdout = '';
  assert.equal(await isQuiet(), true);
  assert.equal(calls.length, 1, '有效期内不重查');
  clock += 3_001;
  assert.equal(await isQuiet(), false);
  assert.equal(calls.length, 2);
});

test('查询失败：照常出声并留日志，不因为查不到就把提醒吞掉', async () => {
  const warnings: string[] = [];
  const { execute } = fake(() => ({ error: new Error('timeout') }));
  assert.equal(await createQuietCheck({ execute, log: { warn: (line) => warnings.push(line) } })(), false);
  assert.equal(warnings.length, 1);
});

test('起进程时同步抛错：这次照常出声，下次仍能查到剪映', async () => {
  let clock = 1_000;
  let broken = true;
  const { execute } = fake(() => {
    if (broken) throw new Error('spawn ENOMEM');
    return { stdout: EDITING };
  });
  const isQuiet = createQuietCheck({ execute, now: () => clock });
  assert.equal(await isQuiet(), false);
  broken = false;
  clock += 3_001;
  assert.equal(await isQuiet(), true, '失败一次不能让静音失效到重启');
});
