/** 仅模拟本地管道和 CDP 协议，不能启动真实 CLI、浏览器或访问账户。 */
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { readInBrowserTab } from './cdp.ts';
import { readCodexPlan } from './plan.ts';
import { createSource } from './source.ts';

test('CLI 等待尾行，读流错误、空输出、超时都正常结束', async (t) => {
  const children: Array<EventEmitter & { stdout: PassThrough }> = [];
  const spawn = childProcess.spawn;
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  childProcess.spawn = (() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    children.push(child);
    return child;
  }) as unknown as typeof spawn;
  syncBuiltinESMExports();
  const run = () => readCodexPlan('mock', '.');
  const first = run();
  children[0].stdout.write('{"id":1,"result":{}}\n');
  children[0].emit('exit', 0);
  children[0].stdout.end('{"id":2,"result":{"rateLimits":{"primary":{"windowDurationMins":300,"usedPercent":10}}}}\n');
  children[0].emit('close', 0);
  assert.equal((await first).fiveHour?.remainingPercent, 90);
  const broken = run();
  children[1].stdout.emit('error', new Error('sensitive'));
  await assert.rejects(broken, /^Error: Codex 查询连接已断开。$/);
  children[1].stdout.emit('error', new Error('late error'));
  const empty = run();
  children[2].emit('close', 0);
  await assert.rejects(empty, /返回额度前退出/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = run();
  t.mock.timers.tick(12_000);
  await flush();
  t.mock.timers.tick(12_000);
  await assert.rejects(slow, /超时/);
  assert.equal(children.length, 5);
});

test('CDP 握手、页面等待、查询和清理均有界，断连后允许刷新', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ webSocketDebuggerUrl: 'mock' }));
  const original = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  let mode = '';
  let connections = 0;
  let closedSends = 0;
  class Socket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    constructor() {
      connections++;
      if (mode !== 'handshake')
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
    }
    send(frame: string) {
      if (this.readyState !== 1) {
        closedSends++;
        return;
      }
      const { id, method, params } = JSON.parse(frame);
      if (mode === 'disconnect' && method === 'Runtime.evaluate') {
        this.close();
        return;
      }
      if (mode === 'query' && params.expression === 'query') return;
      if (mode === 'cleanup' && method === 'Target.closeTarget') return;
      const result =
        method === 'Target.createTarget'
          ? { targetId: 'target' }
          : method === 'Target.attachToTarget'
            ? { sessionId: 'session' }
            : { result: { value: params.expression === 'query' ? 'ok' : ['mock', 'complete'] } };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }));
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.());
    }
  }
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const source = createSource(
    () =>
      readInBrowserTab({
        cdpUrl: 'mock',
        url: 'mock',
        expectPrefix: 'mock',
        sameSite: 'mock',
        expression: 'query',
        site: 'mock',
        timeoutMs: 100,
      }),
    { refreshMs: 1, retryMs: 1, minForceMs: 0 },
  );
  for (mode of ['handshake', 'disconnect', 'query', 'cleanup', 'normal']) {
    const read = source.ensure(true);
    await flush();
    t.mock.timers.tick(100);
    await flush();
    t.mock.timers.tick(3000);
    await flush();
    assert.equal(source.peek().refreshing, false, mode);
    await read;
    if (mode === 'cleanup' || mode === 'normal') assert.equal(source.peek().data, 'ok');
    else assert.ok(source.peek().error);
  }
  assert.equal(closedSends, 0);
  assert.equal(connections, 5);
});
