/** AI 用量面板：解析器、配置、缓存节流与凭据门控的回归。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { installDesktopAuth, type DesktopSession } from '../../app/desktop-auth.ts';
import {
  createCodexApiReader,
  creditCycle,
  nextRefresh,
  parseOpenAiGrants,
  summarizeClaudeConsole,
  summarizeDeepSeek,
  summarizeOpenAiKeys,
} from './api-keys.ts';
import { parseUsageConfig } from './config.ts';
import {
  createClaudePlanReader,
  createClaudeTokenProbe,
  summarizeClaudeHeaders,
  summarizeClaudeHistory,
  summarizeClaudeUsage,
  summarizeCodex,
  type PlanUsage,
} from './plan.ts';
import { createLazySecret } from './secrets.ts';
import { createSource } from './source.ts';
import { createUsageServiceFrom, type UsageSources } from './index.ts';

test('Codex rateLimits：按窗口时长识别 5 小时与周窗口', () => {
  const r = summarizeCodex(
    {
      rateLimitsByLimitId: {
        codex: {
          planType: 'pro',
          primary: { windowDurationMins: 300, usedPercent: 40, resetsAt: 100 },
          secondary: { windowDurationMins: 10080, usedPercent: 100.5, resetsAt: 200 },
        },
      },
    },
    5,
  );
  assert.deepEqual(r.fiveHour, { remainingPercent: 60, usedPercent: 40, resetsAt: 100 });
  assert.equal(r.weekly?.remainingPercent, 0);
  assert.equal(r.plan, 'pro');
  assert.throws(() => summarizeCodex({ rateLimits: {} }), /没有返回/);
});

test('Claude get_usage：深搜 five_hour / seven_day，ISO 与毫秒重置时间都转成秒', () => {
  const r = summarizeClaudeUsage({
    rate_limits: {
      five_hour: { utilization: 10, resets_at: '2026-11-06T00:00:00Z' },
      seven_day: { utilization: 3, resets_at: 1794524400000 },
    },
  });
  assert.equal(r.fiveHour?.remainingPercent, 90);
  assert.equal(r.fiveHour?.resetsAt, Date.parse('2026-11-06T00:00:00Z') / 1000);
  assert.equal(r.weekly?.resetsAt, 1794524400);
  assert.throws(() => summarizeClaudeUsage({ rate_limits: null }), /没有返回套餐额度/);
  assert.throws(
    () => summarizeClaudeUsage({ subscription_type: null, rate_limits_available: false, rate_limits: null }),
    /未登录.*claude auth login/,
  );
  assert.throws(
    () => summarizeClaudeUsage({ subscription_type: 'max', rate_limits_available: false, rate_limits: null }),
    /没有套餐额度数据/,
  );
  const hist = summarizeClaudeHistory({
    samples: [
      { t: 1, u: { fh: 50, sd: 20 } },
      { t: 2, u: { fh: 10, sd: 30 } },
    ],
  });
  assert.equal(hist.updatedAt, 2);
  assert.equal(hist.weekly?.remainingPercent, 70);
});

test('OpenAI Credit grants 页：只合计未过期的 Available 行', () => {
  const text =
    'RECEIVED STATE BALANCE EXPIRES\nOct 29, 2026  Available  $47.00 / $50.00  Dec 05, 2026\nSep 01, 2026  Expired  $0.00 / $100.00  Oct 01, 2026\n';
  const g = parseOpenAiGrants(text, Date.parse('2026-11-05T00:00:00Z'));
  assert.equal(g.grantUsd, 50);
  assert.equal(g.remainingUsd, 47);
  assert.equal(g.cycleStart, Date.parse('2026-10-29T00:00:00Z'));
  assert.equal(g.nextResetAt, Date.parse('2026-12-05T00:00:00Z'));
  assert.throws(() => parseOpenAiGrants('garbage'), /无法识别/);
});

test('OpenAI Credit grants：识别 US$ 金额，忽略失效行和页头汇总', () => {
  const text =
    'US$70.00 / US$90.00\nReceived\tState\tBalance\tExpires\nDec 05, 2026\tAvailable\tUS$12.34 / US$20.00\tJan 05, 2027\nNov 05, 2026\tUnavailable\tUS$10.00 / US$20.00\t-';
  assert.deepEqual(parseOpenAiGrants(text, Date.UTC(2026, 11, 6)), {
    grantUsd: 20,
    remainingUsd: 12.34,
    cycleStart: Date.UTC(2026, 11, 5),
    nextResetAt: Date.UTC(2027, 0, 5),
  });
});

test('OpenAI Key 汇总：未知 Key 的花费计入总额；余额缺失时按花费推算', () => {
  const r = summarizeOpenAiKeys(
    {
      keys: [{ id: 'k1', name: 'Local', project: 'P' }],
      cost: [
        { api_key_id: 'k1', amount: { value: 1.5 } },
        { api_key_id: 'kx', amount: { value: '0.5' } },
      ],
      usage: [{ api_key_id: 'k1', num_model_requests: 3, input_tokens: 10, output_tokens: 5 }],
    },
    { grantUsd: 200, remainingUsd: null, nextResetAt: 9, source: 'config' },
    1,
  );
  assert.equal(r.totalCostUsd, 2);
  assert.equal(r.remainingUsd, 198);
  assert.deepEqual(r.keys[0], { id: 'k1', name: 'Local', project: 'P', costUsd: 1.5, requests: 3, tokens: 15 });
});

test('OpenAI 零赠额保留零，仅在没有页面数据时估算，过期缓存不冒充可用余额', async (t) => {
  const config = parseUsageConfig({});
  const starts = new Set<string>();
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/api_keys?')) return Response.json({ data: [{ id: 'a' }] });
    if (url.includes('/projects?')) return Response.json({ data: [{ id: 'p', status: 'active' }] });
    starts.add(new URL(url).searchParams.get('start_time')!);
    return Response.json({ data: [{ results: [{ api_key_id: 'a', amount: { value: 5 } }] }] });
  });
  const read = (data: ReturnType<typeof parseOpenAiGrants> | null, error: string | null = null) =>
    createCodexApiReader(config, { get: async () => 'mock', forget() {} }, async () => ({ data, error }))();
  const row = 'Jan 01, 2020 Available $195.00 / $200.00 Feb 01, 2020';
  for (const page of ['No credit grants', row]) {
    const result = await read(parseOpenAiGrants(page));
    assert.equal(result.creditSource, 'openai-credit-grants');
    assert.equal(result.grantUsd, 0);
    assert.equal(result.remainingUsd, 0);
    assert.equal(result.totalCostUsd, 5);
  }
  const expired = await read(parseOpenAiGrants(row, Date.UTC(2020, 0, 31)), '刷新失败');
  assert.equal(expired.remainingUsd, null);
  assert.match(expired.creditError ?? '', /过期.*刷新失败/);
  const estimate = await read(null, '无法读取');
  assert.equal(estimate.remainingUsd, 195);
  assert.equal(estimate.creditSource, 'config');
  const zero = await createCodexApiReader(
    parseUsageConfig({ credits: { codex: { grantUsd: 0 } } }),
    { get: async () => 'mock', forget() {} },
    async () => ({ data: null, error: '无法读取' }),
  )();
  assert.equal(zero.remainingUsd, 0);
  assert.equal(zero.grantUsd, 0);
  assert.deepEqual([...starts], [String(creditCycle(1).cycleStart / 1000)]);
});

test('Claude Console 换 Key：保留已归档及无法归属的成本，即使已无在用 Key', () => {
  for (const active of [true, false]) {
    const result = summarizeClaudeConsole(
      {
        keys: [
          { id: 'a', name: 'current', status: active ? 'active' : 'archived' },
          { id: 'b', name: 'old', status: 'archived' },
        ],
        cost: [
          { api_key_id: 'a', amount: 300 },
          { group: { api_key_id: 'b' }, cost: { amount: 8000, requests: 2 } },
          { amount: 900 },
        ],
        usage: [{ api_key_id: 'b', total_tokens: 500 }],
      },
      parseUsageConfig({}).credits.claude,
    );
    assert.equal(result.totalCostUsd, 92);
    assert.equal(result.remainingUsd, 108);
    assert.equal(
      result.keys.reduce((n, k) => n + k.costUsd, 0),
      92,
    );
    const other = result.keys.find((k) => k.name.includes('其他'));
    assert.equal(other?.costUsd, active ? 89 : 92);
    assert.equal(other?.requests, 2);
    assert.equal(other?.tokens, 500);
  }
});

test('Claude Console 汇总：排除 admin Key，多笔赠送叠加并给出最近到期金额', () => {
  const now = Date.parse('2026-11-05T00:00:00Z');
  const r = summarizeClaudeConsole(
    {
      keys: [
        { id: 'a', name: 'Local DSH', status: 'active' },
        { id: 'b', name: 'Monitor Admin', status: 'active' },
        { id: 'c', name: 'Old', status: 'archived' },
      ],
      cost: [{ group: { api_key_id: 'a' }, cost: { amount: '1050', requests: 7 } }],
      usage: [{ group: { api_key_id: 'a' }, usage: { input_tokens: 5, cache: { cache_read_tokens: 2 } } }],
      grants: [
        { remainingMinor: 3663, grantedMinor: 20000, expiresAt: '2026-11-07T00:00:00Z' },
        { remainingMinor: 20000, grantedMinor: 20000, expiresAt: '2026-12-07T00:00:00Z' },
        { remainingMinor: 9999, grantedMinor: 20000, expiresAt: '2026-10-01T00:00:00Z' },
      ],
    },
    { grantUsd: 200, resetDay: 1, expiresAt: null },
    now,
  );
  assert.deepEqual(
    r.keys.map((k) => k.name),
    ['Local DSH'],
  );
  assert.equal(r.keys[0].costUsd, 10.5);
  assert.equal(r.keys[0].tokens, 7);
  assert.equal(r.grantUsd, 400);
  assert.equal(r.remainingUsd, 236.63);
  assert.equal(r.expiringUsd, 36.63);
  assert.equal(r.nextResetAt, Date.parse('2026-11-07T00:00:00Z'));
});

test('DeepSeek 余额解析', () => {
  const r = summarizeDeepSeek({
    is_available: true,
    balance_infos: [{ currency: 'USD', total_balance: '92.06', granted_balance: '1.66', topped_up_balance: '90.39' }],
  });
  assert.equal(r.balances[0].total, 92.06);
  assert.throws(() => summarizeDeepSeek({}), /没有返回余额/);
});

test('赠送周期：纽约时间每月刷新日与已知到期日后的按月推算', () => {
  const now = Date.parse('2026-11-05T12:00:00Z');
  const c = creditCycle(1, now);
  assert.equal(new Date(c.cycleStart).toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(new Date(c.nextResetAt).toISOString(), '2026-12-01T05:00:00.000Z');
  assert.equal(
    nextRefresh({ grantUsd: 200, resetDay: 1, expiresAt: Date.parse('2026-10-07T00:00:00Z') }, now),
    Date.parse('2026-11-07T00:00:00Z'),
  );
});

test('配置：非法字段回落默认，标识符只来自本机文件', () => {
  const empty = parseUsageConfig(null);
  assert.equal(empty.opReaderDir, null);
  assert.equal(empty.deepseekItem, null);
  assert.equal(empty.openrouterItem, null);
  assert.equal(empty.cdpUrl, 'http://127.0.0.1:9222');
  const c = parseUsageConfig({
    onePassword: {
      readerDir: 'D:/x',
      items: { deepseek: 'abc', openaiAdmin: ' ', claudeOauth: 'tok1', openrouter: ' router ' },
    },
    credits: { claude: { expiresAt: '2026-11-07', resetDay: 40 } },
  });
  assert.equal(c.opReaderDir, 'D:/x');
  assert.equal(c.deepseekItem, 'abc');
  assert.equal(c.openrouterItem, 'router');
  assert.equal(c.openaiAdminItem, null);
  assert.equal(c.claudeOauthItem, 'tok1');
  assert.equal(c.credits.claude.resetDay, 1);
  assert.equal(c.credits.claude.expiresAt, Date.parse('2026-11-07T00:00:00Z'));
});

test('赠额提前到期时两层缓存都提前刷新，失败后仍按重试间隔节流', async () => {
  let now = 0;
  let calls = 0;
  const timing = {
    refreshMs: 600,
    minForceMs: 100,
    retryMs: 20,
    expiresAt: (d: { nextResetAt: number }) => d.nextResetAt,
  };
  const grants = createSource(
    async () => {
      if (++calls === 2) throw new Error('临时错误');
      return { nextResetAt: now + 10 };
    },
    timing,
    () => now,
  );
  const outer = createSource(
    async () => {
      await grants.ensure();
      const s = grants.peek();
      if (s.error) throw new Error(s.error);
      return s.data!;
    },
    { ...timing, refreshMs: 200 },
    () => now,
  );
  await outer.ensure();
  now = 9;
  await outer.ensure();
  assert.equal(calls, 1);
  now = 10;
  await outer.ensure(true);
  assert.equal(calls, 2);
  assert.equal(outer.peek().stale, true);
  now = 29;
  await outer.ensure();
  assert.equal(calls, 2);
  now = 30;
  await outer.ensure();
  assert.equal(calls, 3);
  assert.equal(outer.peek().data?.nextResetAt, 40);
});

test('缓存来源：节流、失败保留旧数据、手动刷新受最短间隔约束、同一时刻只读一次', async () => {
  let t = 0;
  let calls = 0;
  let fail = false;
  const src = createSource(
    async () => {
      calls++;
      if (fail) throw new Error('boom');
      return calls;
    },
    { refreshMs: 100, retryMs: 50, minForceMs: 20 },
    () => t,
  );
  await Promise.all([src.ensure(), src.ensure()]);
  assert.equal(calls, 1);
  assert.equal(src.peek().data, 1);
  t = 10;
  await src.ensure(true);
  assert.equal(calls, 1, '最短间隔内的手动刷新被忽略');
  t = 30;
  await src.ensure(true);
  assert.equal(calls, 2);
  fail = true;
  t = 200;
  await src.ensure();
  assert.deepEqual(
    { ...src.peek(), okAt: null },
    { data: 2, error: 'boom', stale: true, refreshing: false, okAt: null },
  );
  t = 220;
  await src.ensure();
  assert.equal(calls, 3, '失败后按 retryMs 而非 refreshMs 重试');
});

test('凭据：未配置不启动读取器，读到后缓存，forget 后重读，错误不带原因细节', async () => {
  let reads = 0;
  const none = createLazySecret({ python: 'python', readerDir: null }, 'id', 'X', async () => 'v');
  await assert.rejects(none.get(), /未配置 X/);
  const s = createLazySecret(
    { python: 'python', readerDir: 'D:/r' },
    'id',
    'X',
    async (o, id) => {
      reads++;
      assert.equal(o.readerDir, 'D:/r');
      assert.equal(id, 'id');
      return 'secret';
    },
    { cooldownMs: 0 },
  );
  assert.equal(await s.get(), 'secret');
  assert.equal(await s.get(), 'secret');
  assert.equal(reads, 1);
  s.forget();
  await s.get();
  assert.equal(reads, 2);
  const bad = createLazySecret({ python: 'python', readerDir: 'D:/r' }, 'id', 'X', async () => {
    throw new Error('raw stderr with secret-ish detail');
  });
  await assert.rejects(bad.get(), (e: Error) => e.message === '无法从 1Password 读取 X。');
});

test('凭据：读取失败或 forget 后 30 分钟内不再读 1Password（账户级 1000 次/天额度）', async () => {
  let now = 1_000_000;
  let reads = 0;
  let fail = true;
  const s = createLazySecret(
    { python: 'python', readerDir: 'D:/r' },
    'id',
    'X',
    async () => {
      reads++;
      if (fail) throw new Error('Too many requests');
      return 'secret';
    },
    { cooldownMs: 30 * 60_000, now: () => now },
  );
  await assert.rejects(s.get(), /无法从 1Password 读取 X/);
  assert.equal(reads, 1);
  // 后台每 3 分钟、面板开着每 30 秒重试：冷却期内一次都不读。
  for (let i = 0; i < 20; i++) {
    now += 30_000;
    await assert.rejects(s.get(), /暂时无法从 1Password 读取 X，约 \d+ 分钟后自动重试/);
  }
  assert.equal(reads, 1);
  fail = false;
  now = 1_000_000 + 30 * 60_000;
  assert.equal(await s.get(), 'secret');
  assert.equal(reads, 2);
  // 密钥被服务端判失效（401）后 forget：同样等冷却期过了才重读。
  s.forget();
  now += 60_000;
  await assert.rejects(s.get(), /X 已失效，更新 1Password 后约 29 分钟内自动重读/);
  assert.equal(reads, 2);
  now += 30 * 60_000;
  assert.equal(await s.get(), 'secret');
  assert.equal(reads, 3);
  // 同时来的多个请求只读一次。
  s.forget();
  now += 30 * 60_000;
  const results = await Promise.all([s.get(), s.get(), s.get()]);
  assert.deepEqual(results, ['secret', 'secret', 'secret']);
  assert.equal(reads, 4);
});

test('凭据：未配置不计冷却；forget 时进行中的读取不写回缓存', async () => {
  let now = 0;
  let reads = 0;
  const opts = { python: 'python', readerDir: null as string | null };
  let release: (v: string) => void = () => undefined;
  const s = createLazySecret(
    opts,
    'id',
    'X',
    () => {
      reads++;
      return new Promise<string>((r) => {
        release = r;
      });
    },
    { cooldownMs: 30 * 60_000, now: () => now },
  );
  await assert.rejects(s.get(), /未配置 X/);
  opts.readerDir = 'D:/r';
  const pending = s.get();
  assert.equal(reads, 1, '未配置那次没有占用冷却');
  s.forget();
  release('old');
  assert.equal(await pending, 'old');
  now += 60_000;
  await assert.rejects(s.get(), /X 已失效/, 'forget 之后进行中的旧值没有写回缓存');
  assert.equal(reads, 1);
});

test('令牌只注入白名单里的渲染页（宠物页与用量面板页）', () => {
  let listener: Parameters<DesktopSession['webRequest']['onBeforeSendHeaders']>[0] | undefined;
  const index = resolve('runtime/electron-helper/index.html');
  const usage = resolve('runtime/electron-helper/usage.html');
  installDesktopAuth(
    { webRequest: { onBeforeSendHeaders: (fn) => (listener = fn) } },
    'http://127.0.0.1:3080',
    [index, usage],
    'tok',
  );
  const send = (page: string): string | undefined => {
    let out: Record<string, string> = {};
    listener!(
      { url: 'http://127.0.0.1:3080/dsh-pet-7340/usage', frame: { url: page, parent: null }, requestHeaders: {} },
      (r) => (out = r.requestHeaders),
    );
    return out['X-DSH-Pet-Token'];
  };
  assert.equal(send(pathToFileURL(usage).href + '?api=x'), 'tok');
  assert.equal(send(pathToFileURL(index).href), 'tok');
  assert.equal(send(pathToFileURL(resolve('runtime/electron-helper/other.html')).href), undefined);
});

test('面板摆放：贴在鱼身右侧不重叠，放不下换左侧，尾巴对准鱼脸，整体钳进工作区', () => {
  type Rect = { x: number; y: number; width: number; height: number };
  const { placePanel } = createRequire(import.meta.url)('../../../runtime/electron-helper/main/usage-window.js') as {
    placePanel: (
      b: Rect,
      a: Rect,
      s: { width: number; height: number },
      z?: number,
    ) => Rect & { side: string; tailY: number };
  };
  const area = { x: 0, y: 0, width: 1920, height: 1040 };
  const body = { x: 400, y: 300, width: 200, height: 300 };
  const right = placePanel(body, area, { width: 312, height: 440 });
  assert.equal(right.side, 'left');
  assert.ok(right.x >= body.x + body.width, '面板不压到鱼身');
  assert.equal(right.y, 300 + 300 * 0.32 - 70);
  assert.equal(right.tailY, 70);
  const left = placePanel({ ...body, x: 1700 }, area, { width: 312, height: 440 });
  assert.equal(left.side, 'right');
  assert.ok(left.x + left.width <= 1700, '左侧放置也不压到鱼身');
  const low = placePanel({ ...body, y: 900 }, area, { width: 312, height: 440 });
  assert.equal(low.y, 600, '贴底时钳进工作区');
  assert.ok(low.tailY > 70 && low.tailY <= 440 - 40, '面板被上推后尾巴下移');
  const zoomed = placePanel(body, area, { width: 546, height: 770 }, 1.75);
  assert.equal(zoomed.x, Math.round(600 + 2 * 1.75));
});

test('后台预热：只刷新不开浏览器标签的来源，面板关着也能保持套餐与余额新鲜', async () => {
  const calls: string[] = [];
  const src = <T>(name: string, value: T) =>
    createSource(async () => (calls.push(name), value), { refreshMs: 1000, retryMs: 1000, minForceMs: 0 });
  const sources = {
    codex: src('codex', {}),
    claude: src('claude', {}),
    codexApi: src('codexApi', { nextResetAt: 1, grantUsd: 200, remainingUsd: 195, totalCostUsd: 5 }),
    claudeApi: src('claudeApi', {}),
    deepseek: src('deepseek', {}),
    openrouter: src('openrouter', { usageUsd: 2 }),
  } as unknown as UsageSources;
  const service = createUsageServiceFrom(async () => sources);
  await service.warm();
  assert.deepEqual(calls.sort(), ['claude', 'codex', 'deepseek', 'openrouter']);
  const snap = await service.snapshot(false, 50);
  assert.ok(snap.codex.okAt !== null && snap.deepseek.okAt !== null);
  assert.equal(snap.codexApi.data?.remainingUsd, null);
  assert.match(snap.codexApi.data?.creditError ?? '', /过期/);
  assert.equal(snap.codexApi.data?.totalCostUsd, 5);
  assert.equal(snap.openrouter.data?.usageUsd, 2);
  assert.ok(snap.openrouter.okAt !== null);
  assert.deepEqual(calls.sort(), ['claude', 'claudeApi', 'codex', 'codexApi', 'deepseek', 'openrouter']);
  const stop = service.startBackground(60000, 60000);
  stop();
});

test('Claude 应答头：7d / 5h 利用率小数转百分比，缺头报错', () => {
  const h = new Headers({
    'anthropic-ratelimit-unified-7d-utilization': '0.11',
    'anthropic-ratelimit-unified-7d-reset': '1794524400',
  });
  const r = summarizeClaudeHeaders(h, 5);
  assert.equal(r.weekly?.usedPercent, 11);
  assert.equal(r.weekly?.remainingPercent, 89);
  assert.equal(r.weekly?.resetsAt, 1794524400);
  assert.equal(r.fiveHour, null);
  assert.equal(r.source, 'claude-token');
  assert.throws(() => summarizeClaudeHeaders(new Headers()), /没有额度信息/);
});

test('Claude 令牌探针：去掉令牌里的换行、只发 1 个输出 token，401 时丢弃缓存的令牌', async () => {
  let forgot = 0;
  const secret = { get: async () => 'sk-ant-oat01-abc\ndef ', forget: () => void forgot++ };
  const seen: { auth: string | null; body: unknown }[] = [];
  let status = 200;
  const fake = (async (_url: unknown, init?: RequestInit) => {
    seen.push({ auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) });
    return new Response('{}', { status, headers: { 'anthropic-ratelimit-unified-7d-utilization': '0.2' } });
  }) as typeof fetch;
  const probe = createClaudeTokenProbe(secret, fake);
  assert.equal((await probe()).weekly?.usedPercent, 20);
  assert.equal(seen[0].auth, 'Bearer sk-ant-oat01-abcdef');
  assert.equal((seen[0].body as { max_tokens: number }).max_tokens, 1);
  status = 401;
  await assert.rejects(probe(), /长期令牌无效/);
  assert.equal(forgot, 1);
});

test('Claude 套餐读取器：CLI 失败才用令牌兜底，按间隔节流，节流期内沿用新鲜的令牌结果', async () => {
  let t = 1_000_000;
  let probes = 0;
  let cliOk = false;
  const live = (used: number, source: string): PlanUsage => ({
    fiveHour: null,
    weekly: { remainingPercent: 100 - used, usedPercent: used, resetsAt: null },
    plan: null,
    source,
    updatedAt: t,
  });
  const read = createClaudePlanReader(null, null, {
    now: () => t,
    probeMinMs: 15 * 60_000,
    readDesktop: async () => null,
    readCli: async () => {
      if (cliOk) return live(30, 'claude-cli');
      throw new Error('Claude CLI 未登录');
    },
    tokenProbe: async () => {
      probes++;
      return live(11, 'claude-token');
    },
  });
  const a = await read();
  assert.equal(a.weekly?.usedPercent, 11);
  assert.equal(a.liveError, undefined);
  t += 5 * 60_000;
  const b = await read();
  assert.equal(probes, 1, '节流期内不再发探针');
  assert.equal(b.liveError, undefined, '新鲜的令牌结果不算过期');
  t += 11 * 60_000;
  await read();
  assert.equal(probes, 2, '过了间隔再发一次');
  cliOk = true;
  const c = await read();
  assert.equal(c.source, 'claude-cli');
  assert.equal(probes, 2, 'CLI 正常时不发探针');
});

test('Claude 无缓存时同时显示两层失败，节流期沿用探针失败原因', async () => {
  let attempts = 0;
  const read = createClaudePlanReader(null, null, {
    readCli: async () => {
      throw new Error('CLI 未登录');
    },
    readDesktop: async () => null,
    tokenProbe: async () => {
      attempts++;
      throw new Error('长期令牌已失效');
    },
  });
  await assert.rejects(read(), /CLI 未登录.*长期令牌已失效/);
  await assert.rejects(read(), /CLI 未登录.*长期令牌已失效/);
  assert.equal(attempts, 1);
});

test('Claude 套餐读取器：令牌也失败时回落旧数据并写明两层原因', async () => {
  const read = createClaudePlanReader(null, null, {
    readDesktop: async () => ({
      fiveHour: null,
      weekly: { remainingPercent: 96, usedPercent: 4, resetsAt: null },
      plan: null,
      source: 'claude-desktop',
      updatedAt: 1,
    }),
    readCli: async () => {
      throw new Error('Claude CLI 未登录。');
    },
    tokenProbe: async () => {
      throw new Error('令牌坏了');
    },
  });
  const r = await read();
  assert.equal(r.weekly?.usedPercent, 4);
  assert.match(r.liveError ?? '', /CLI 未登录.*长期令牌兜底也失败：令牌坏了/);
});
