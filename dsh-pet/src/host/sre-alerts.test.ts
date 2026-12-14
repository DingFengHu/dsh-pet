/**
 * 报警收件箱：看板读取、状态标签、审计标记、路由校验，以及面板窗口与菜单接线。
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { installDesktopAuth, type DesktopSession } from '../app/desktop-auth.ts';
import { handleSreAlertsRoutes } from './routes/sre-alerts.ts';
import type { PetRouteDeps } from './routes/types.ts';
import { alertStatus, BOARD_STALE_MS, createSreAlerts } from './sre-alerts.ts';

const T0 = 1_797_000_000; // 看板里的时间是 epoch 秒

function item(file: string, phase: string, result: string | null, extra: Record<string, unknown> = {}) {
  return {
    file,
    phase,
    result,
    title: '定时任务失败 · ' + file,
    source: 'hermes_watch',
    key: 'k:' + file,
    at: '2026-12-13T19:27:50-05:00',
    body: '正文',
    uuid: phase === 'legacy' ? null : '0455e3eb-980f-49ac-a650-a2ced1686750',
    started: phase === 'legacy' ? null : T0,
    finished: phase === 'finished' ? T0 + 60 : null,
    summary: phase === 'finished' ? '结论' : '',
    resume: phase === 'legacy' ? null : 'cd /d X && claude --resume u',
    ...extra,
  };
}

function setup(items: unknown[], reviewed?: Record<string, number>) {
  const dir = mkdtempSync(join(tmpdir(), 'sre-alerts-'));
  writeFileSync(join(dir, 'board.json'), JSON.stringify({ v: 1, updated: T0, items }), 'utf8');
  if (reviewed) writeFileSync(join(dir, 'reviewed.json'), JSON.stringify(reviewed), 'utf8');
  return dir;
}

const NOW = () => T0 * 1000 + 30_000;

test('状态标签：会话说已处理只算待审计，标过审计才算已解决', () => {
  assert.equal(alertStatus({ phase: 'queued', result: null }, false), 'queued');
  assert.equal(alertStatus({ phase: 'running', result: null }, true), 'running');
  assert.equal(alertStatus({ phase: 'finished', result: '已处理' }, false), 'review');
  assert.equal(alertStatus({ phase: 'finished', result: '需要虎哥' }, false), 'needs-you');
  assert.equal(alertStatus({ phase: 'finished', result: '未处理完' }, false), 'unfixed');
  assert.equal(alertStatus({ phase: 'finished', result: '未处理完' }, true), 'resolved');
  assert.equal(alertStatus({ phase: 'finished', result: '已处理' }, true), 'resolved');
  assert.equal(alertStatus({ phase: 'legacy', result: null }, true), 'legacy');
});

test('快照：读看板、合并审计标记、计数，坏条目跳过', async () => {
  const dir = setup(
    [
      item('a.json', 'queued', null),
      item('b.json', 'running', null),
      item('c.json', 'finished', '已处理'),
      item('d.json', 'finished', '需要虎哥'),
      item('e.json', 'finished', '已处理'),
      item('f.json', 'legacy', null),
      item('../evil.json', 'finished', '已处理'),
      { file: 'g.json' },
    ],
    { 'e.json': 1 },
  );
  try {
    const s = await createSreAlerts({ userRoot: dir, dir, now: NOW }).snapshot();
    assert.equal(s.available, true);
    assert.equal(s.stale, false);
    assert.equal(s.updatedAt, T0 * 1000);
    assert.deepEqual(
      s.items.map((i) => [i.file, i.status.code, i.status.label, i.reviewed]),
      [
        ['a.json', 'queued', '排队中', false],
        ['b.json', 'running', '处理中', false],
        ['c.json', 'review', '待审计', false],
        ['d.json', 'needs-you', '需要你', false],
        ['e.json', 'resolved', '已解决', true],
        ['f.json', 'legacy', '旧记录', false],
      ],
    );
    assert.equal(s.attention, 2);
    assert.equal(s.active, 2);
    const late = await createSreAlerts({ userRoot: dir, dir, now: () => NOW() + BOARD_STALE_MS }).snapshot();
    assert.equal(late.stale, true, '看板超过 5 分钟没更新要提示巡检停了');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('看板缺失或读坏：不抛错，给出原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sre-alerts-'));
  try {
    const missing = await createSreAlerts({ userRoot: dir, dir }).snapshot();
    assert.equal(missing.available, false);
    assert.match(missing.message ?? '', /还没有看板文件/);
    writeFileSync(join(dir, 'board.json'), '{坏的', 'utf8');
    const broken = await createSreAlerts({ userRoot: dir, dir }).snapshot();
    assert.equal(broken.available, false);
    assert.match(broken.message ?? '', /读不出来/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计标记：标上、取消、并发不丢、不在看板里的拒绝', async () => {
  const dir = setup([item('c.json', 'finished', '已处理'), item('d.json', 'finished', '未处理完')]);
  try {
    const svc = createSreAlerts({ userRoot: dir, dir, now: NOW });
    const both = await Promise.all([svc.review('c.json', true), svc.review('d.json', true)]);
    assert.deepEqual(both, [true, true]);
    const marks = JSON.parse(readFileSync(join(dir, 'reviewed.json'), 'utf8')) as Record<string, number>;
    assert.deepEqual(Object.keys(marks).sort(), ['c.json', 'd.json'], '两次并发标记都要留下');
    assert.equal((await svc.snapshot()).attention, 0);
    assert.equal(await svc.review('c.json', false), true);
    const s = await svc.snapshot();
    assert.equal(s.items.find((i) => i.file === 'c.json')?.status.code, 'review');
    assert.equal(await svc.review('zzz.json', true), false);
    assert.equal(await svc.review('..\\board.json', true), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计标记文件读坏时不写，已有内容原样保留', async () => {
  const dir = setup([item('c.json', 'finished', '已处理')]);
  try {
    writeFileSync(join(dir, 'reviewed.json'), '{坏的', 'utf8');
    const svc = createSreAlerts({ userRoot: dir, dir, now: NOW });
    await assert.rejects(svc.review('c.json', true));
    assert.equal(readFileSync(join(dir, 'reviewed.json'), 'utf8'), '{坏的');
    assert.equal((await svc.snapshot()).items[0]?.status.code, 'review', '展示时读不出来当作没标过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('路由：GET 快照，POST 只收 {file, reviewed}', async () => {
  const dir = setup([item('c.json', 'finished', '已处理')]);
  try {
    const deps = { sreAlerts: createSreAlerts({ userRoot: dir, dir, now: NOW }) } as unknown as PetRouteDeps;
    const call = (rest: string, method: string, body?: string) =>
      handleSreAlertsRoutes(deps, { url: new URL('http://127.0.0.1/x'), rest, method, body });
    assert.equal(await call('usage', 'GET'), undefined, '别的路径不接');
    const get = await call('sre-alerts', 'GET');
    assert.equal(get?.kind, 'json');
    assert.equal((get as { obj: { items: unknown[] } }).obj.items.length, 1);
    assert.equal(((await call('sre-alerts', 'POST')) as { status: number }).status, 405);
    assert.equal(((await call('sre-alerts/review', 'GET')) as { status: number }).status, 405);
    assert.equal(((await call('sre-alerts/review', 'POST', '{')) as { status: number }).status, 400);
    const bad = async (body: unknown) =>
      ((await call('sre-alerts/review', 'POST', JSON.stringify(body))) as { obj: { ok: boolean } }).obj.ok;
    assert.equal(await bad({ file: 'c.json', reviewed: 'yes' }), false);
    assert.equal(await bad({ file: 'c.json', reviewed: true, x: 1 }), false);
    assert.equal(await bad({ file: '../c.json', reviewed: true }), false);
    assert.equal(await bad({ file: 'c.json', reviewed: true }), true);
    const none = await handleSreAlertsRoutes({} as PetRouteDeps, {
      url: new URL('http://127.0.0.1/x'),
      rest: 'sre-alerts',
      method: 'GET',
    });
    assert.equal((none as { obj: { reason: string } }).obj.reason, 'unsupported');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('面板窗口：复用用量窗口，加载 alerts.html，只认 alerts: 高度上报', () => {
  const { createUsageWindow } = createRequire(import.meta.url)(
    '../../runtime/electron-helper/main/usage-window.js',
  ) as {
    createUsageWindow: (deps: Record<string, unknown>) => { toggle(body?: unknown): void };
  };
  const loaded: string[] = [];
  const titles: Array<(e: { preventDefault(): void }, t: string) => void> = [];
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  class FakeWin {
    webContents = {
      on() {},
      setZoomFactor() {},
      setWindowOpenHandler() {},
      executeJavaScript: () => Promise.resolve(),
      focus() {},
    };
    opts: { width: number; title: string };
    constructor(opts: { width: number; title: string }) {
      this.opts = opts;
    }
    setAlwaysOnTop() {}
    on(ev: string, fn: (e: { preventDefault(): void }, t: string) => void) {
      if (ev === 'page-title-updated') titles.push(fn);
    }
    loadFile(file: string) {
      loaded.push(file);
      return Promise.resolve();
    }
    isDestroyed() {
      return false;
    }
    isVisible() {
      return false;
    }
    getBounds() {
      return { x: 0, y: 0, width: this.opts.width, height: 400 };
    }
    setBounds() {}
    show() {}
    focus() {}
  }
  const panel = createUsageWindow({
    BrowserWindow: FakeWin,
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => ({ workArea: area }),
      getDisplayMatching: () => ({ workArea: area }),
    },
    helperDir: '/h',
    apiUrl: 'http://127.0.0.1/dsh-pet-7340/sre-alerts',
    page: 'alerts.html',
    tag: 'alerts',
    width: 392,
    windowTitle: '报警收件箱',
  });
  panel.toggle({ x: 100, y: 100, width: 80, height: 80 });
  assert.match(loaded[0] ?? '', /alerts\.html$/);
  let prevented = 0;
  const ev = { preventDefault: () => prevented++ };
  titles[0]!(ev, 'usage:500');
  assert.equal(prevented, 0, '别的面板的前缀不认');
  titles[0]!(ev, 'alerts:500');
  assert.equal(prevented, 1);
});

test('接线：菜单项、IPC、令牌白名单都在', () => {
  const read = (p: string) => readFileSync(resolve(p), 'utf8');
  const menu = read('runtime/electron-helper/sprite/menu.js');
  assert.match(menu, /label: '报警收件箱', action: 'alerts'/);
  assert.match(menu, /leaf\.action === 'alerts'/);
  assert.match(read('runtime/electron-helper/preload.js'), /pet:toggle-alerts/);
  assert.match(read('runtime/electron-helper/main/ipc.js'), /ipcMain\.on\('pet:toggle-alerts'/);
  assert.match(read('src/app/main.ts'), /runtime\/electron-helper\/alerts\.html/);
  const page = read('runtime/electron-helper/alerts.html');
  assert.doesNotMatch(page, /innerHTML|insertAdjacentHTML|outerHTML/, '外部文本只能 textContent 写入');

  let listener: Parameters<DesktopSession['webRequest']['onBeforeSendHeaders']>[0] | undefined;
  const alerts = resolve('runtime/electron-helper/alerts.html');
  installDesktopAuth(
    { webRequest: { onBeforeSendHeaders: (fn) => (listener = fn) } },
    'http://127.0.0.1:3080',
    [alerts],
    'tok',
  );
  let out: Record<string, string> = {};
  listener!(
    {
      url: 'http://127.0.0.1:3080/dsh-pet-7340/sre-alerts/review',
      frame: { url: pathToFileURL(alerts).href + '?api=x', parent: null },
      requestHeaders: {},
    },
    (r) => (out = r.requestHeaders),
  );
  assert.equal(out['X-DSH-Pet-Token'], 'tok');
});
