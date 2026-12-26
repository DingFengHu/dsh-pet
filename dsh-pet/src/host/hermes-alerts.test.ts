/** Hermes 提醒的去重、持久化、局部降级与本地确认回归。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHermesAlerts } from './hermes-alerts.ts';
import { PollStateStore } from './state.ts';
import { handleHermesRoutes } from './routes/hermes.ts';
import { makeAlertId, pendingSchema, snapshotSchema } from './hermes-policy.ts';
import type { PetRouteDeps } from './routes/types.ts';

const snapshot = (extra: Record<string, unknown> = {}) => ({
  profiles: [{ name: 'default', available: true }],
  decisions: [{ profile: 'default', sessionId: 'local-1', requestId: 'req-1', method: 'approval' }],
  jobs: [],
  runs: [],
  incomplete: false,
  issues: [],
  ...extra,
});
const job = (at: string, status = 'error') => ({
  profile: 'default',
  id: 'job-1',
  last_status: status,
  last_failure_at: at,
});
const view = (state: PollStateStore) =>
  state.read().sections.hermesAlerts.data as {
    petId: string;
    alerts: { id: string; title: string; message: string; url?: string; historyRemaining?: number }[];
    stale: boolean;
    error?: string;
  };
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hermes-'));
  const state = new PollStateStore();
  const file = join(dir, 'hermes.json');
  const alerts = createHermesAlerts({ file, state, petId: () => 'main' });
  await alerts.initialize();
  return { dir, file, state, alerts };
}

test('重复快照复用不可变视图，不序列化整份磁盘状态和提醒，视图与持久化独立判重', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hermes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = new PollStateStore();
  let target = 'main';
  let writes = 0;
  const alerts = createHermesAlerts({
    file: join(dir, 'test.json'),
    state,
    petId: () => target,
    persist: async () => {
      writes++;
    },
  });
  const decision = { ...snapshot().decisions[0], sessionId: 'no/deep/link' };
  const same = snapshot({ decisions: [decision] });
  await alerts.accept(same);
  const first = view(state);
  assert.equal('url' in first.alerts[0], false);
  const encode = t.mock.method(JSON, 'stringify');
  await alerts.accept(snapshot({ decisions: [{ ...decision, title: undefined, text: undefined }] }));
  await alerts.accept(same);
  alerts.refreshTarget();
  encode.mock.restore();
  // 生成单条 id 时仍可序列化短数组，禁止为判重而复制整份正文。
  const serialized = encode.mock.calls.map((call) => call.arguments[0]);
  assert.ok(
    !serialized.some((value) => value && typeof value === 'object' && ('alerts' in value || 'pending' in value)),
  );
  assert.equal(view(state), first);
  assert.equal(writes, 1);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.alerts) && Object.isFrozen(first.alerts[0]));
  await alerts.accept({ ...same, profiles: [...same.profiles, { name: 'extra', available: true }] });
  assert.equal(view(state), first, '仅新增磁盘基线不重发');
  assert.equal(writes, 2);
  target = 'other';
  alerts.refreshTarget();
  assert.equal(view(state).petId, 'other');
  alerts.offline();
  const offline = view(state);
  alerts.offline();
  assert.equal(view(state), offline);
  await alerts.accept(same);
  assert.equal(view(state).stale, false);
  assert.equal('error' in view(state), false);
  assert.equal(writes, 2, '切换接收者、离线和恢复不改磁盘');
});

test('旧提醒按 kind 验证全部类型，不允许跨类型字段或未知类型', () => {
  for (const kind of ['decision', 'cron', 'huniu', 'claude', 'claude-fail', 'dsh', 'dsh-fail', 'win-fail'] as const) {
    const internal = kind === 'decision' || kind === 'cron';
    const item = {
      id: makeAlertId(kind, ['test']),
      profile: 'default',
      kind,
      title: kind === 'huniu' ? '虎妞' : '示例',
      message: '测试',
      ...(internal ? { sessionId: 'session' } : { at: 1 }),
    };
    assert.deepEqual(pendingSchema.parse(item), item);
    assert.equal(pendingSchema.safeParse({ ...item, ...(internal ? { at: 1 } : { sessionId: 's' }) }).success, false);
    assert.equal(pendingSchema.safeParse({ ...item, kind: 'unknown' }).success, false);
  }
});

test('重复快照不推进 counter，确认落盘后抑制旧 id，新请求仍提醒', async () => {
  const { dir, file, state, alerts } = await fixture();
  try {
    await alerts.accept(snapshot());
    const id = view(state).alerts[0]!.id;
    assert.equal(view(state).alerts[0]!.url, 'hermes://open/local-1');
    const counter = state.read().counter;
    await alerts.accept(snapshot());
    await alerts.accept(snapshot({ decisions: [...snapshot().decisions, ...snapshot().decisions] }));
    assert.equal(view(state).alerts.length, 1);
    assert.equal(state.read().counter, counter);
    assert.equal(await alerts.ack(id), true);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).dismissed[0], id);
    assert.equal(await alerts.ack(id), false);
    await alerts.accept(snapshot());
    assert.deepEqual(view(state).alerts, []);
    const restarted = createHermesAlerts({ file, state, petId: () => 'main' });
    await restarted.accept(snapshot());
    assert.deepEqual(view(state).alerts, []);
    await restarted.accept(
      snapshot({
        decisions: [{ profile: 'default', sessionId: 'local-1', requestId: 'req-2', method: 'approval' }],
      }),
    );
    assert.notEqual(view(state).alerts[0]!.id, id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('cron 初始历史不提醒，后续失败 sticky 跨成功与重启直到确认，新运行重新提醒', async () => {
  const { dir, file, state, alerts } = await fixture();
  try {
    await alerts.accept(snapshot({ decisions: [], jobs: [job('old')] }));
    assert.deepEqual(view(state).alerts, []);
    await alerts.accept(snapshot({ jobs: [job('new')] }));
    assert.equal(view(state).alerts.length, 2);
    assert.equal(view(state).alerts[0]!.title, 'Hermes 中“未命名”的这个任务需要你批准');
    const cronId = view(state).alerts[1]!.id;
    await alerts.accept(snapshot({ decisions: [], jobs: [job('new', 'ok')] }));
    assert.equal(view(state).alerts[0]!.id, cronId);
    const restarted = createHermesAlerts({ file, state, petId: () => 'main' });
    await restarted.initialize();
    assert.equal(view(state).alerts[0]!.id, cronId);
    await restarted.ack(cronId);
    await restarted.accept(snapshot({ decisions: [], jobs: [job('new', 'ok')] }));
    assert.deepEqual(view(state).alerts, []);
    await restarted.accept(snapshot({ decisions: [], jobs: [job('newer')] }));
    assert.notEqual(view(state).alerts[0]!.id, cronId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('离线和部分决策失败保留旧行，jobs 失败不阻止成功决策清空', async () => {
  const { dir, state, alerts } = await fixture();
  try {
    await alerts.accept(snapshot());
    alerts.offline();
    assert.equal(view(state).stale, true);
    assert.equal(view(state).alerts.length, 1);
    await alerts.accept(
      snapshot({
        decisions: [],
        incomplete: true,
        issues: [{ profile: 'default', stage: 'decisions', code: 'read_failed' }],
      }),
    );
    assert.equal(view(state).alerts.length, 1);
    await alerts.accept(
      snapshot({
        decisions: [],
        incomplete: true,
        issues: [{ profile: 'default', stage: 'jobs', code: 'read_failed' }],
      }),
    );
    assert.equal(view(state).alerts.length, 0);
    assert.equal(view(state).stale, true);
    await alerts.accept(snapshot());
    await alerts.accept(
      snapshot({ profiles: [{ name: 'default', available: false }], decisions: [], incomplete: true }),
    );
    assert.equal(view(state).alerts.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('写盘失败不假确认、不清空可见提醒', async () => {
  const { dir, file, state, alerts } = await fixture();
  try {
    await alerts.accept(snapshot());
    const failing = createHermesAlerts({
      file,
      state,
      petId: () => 'main',
      persist: async () => {
        throw new Error('disk full');
      },
    });
    await failing.initialize();
    const id = view(state).alerts[0]!.id;
    await assert.rejects(failing.ack(id));
    assert.equal(view(state).alerts[0]!.id, id);
    assert.equal(view(state).error, 'state-persist-failed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('合法旧版大文件跨过 2 MiB 后仍能重启、收件和确认', async (t) => {
  const { dir, file, state } = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const message = '测'.repeat(4000);
  const pending = Array.from({ length: 172 }, (_, i) => ({
    id: makeAlertId('huniu', [String(i)]),
    profile: 'default',
    kind: 'huniu',
    title: '虎妞',
    message,
    at: 1_800_000_000_000 + i,
  }));
  const initial = JSON.stringify({ stateVersion: 1, dismissed: [], pending, baselineProfiles: [] });
  assert.ok(Buffer.byteLength(initial) < 2 * 1024 * 1024);
  await writeFile(file, initial);
  const options = { file, state, petId: () => 'main' };
  const first = createHermesAlerts(options);
  assert.equal(await first.pushHuniu('last', message), 'shown');
  first.stop();
  const large = await readFile(file);
  assert.ok(large.length > 2 * 1024 * 1024);
  const restarted = createHermesAlerts(options);
  await restarted.initialize();
  assert.equal(view(state).alerts.length, 173);
  assert.deepEqual(await readFile(file), large);
  assert.equal(await restarted.pushHuniu('last', message), 'duplicate');
  assert.equal(await restarted.ack(pending[0]!.id), true);
  assert.equal(await restarted.pushHuniu('new', message), 'shown');
  assert.equal(view(state).alerts.length, 173);
});

test('超过 16 MiB 的文件即使 JSON 有效也拒绝加载，拒收新消息并保留原件', async (t) => {
  const { dir, file, state } = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const json = JSON.stringify({ stateVersion: 1, dismissed: [], pending: [], baselineProfiles: [] });
  await writeFile(file, json.padEnd(16 * 1024 * 1024 + 1));
  const alerts = createHermesAlerts({ file, state, petId: () => 'main' });
  await alerts.initialize();
  assert.equal(view(state).error, 'state-load-failed');
  await assert.rejects(alerts.pushHuniu('new', '新消息'), /state-too-large/);
  assert.equal((await readFile(file)).length, 16 * 1024 * 1024 + 1);
});

test('损坏状态可见失败且不覆盖原文件，快照不接受无界结构', async () => {
  const { dir, file, state } = await fixture();
  try {
    await writeFile(file, 'broken');
    const alerts = createHermesAlerts({ file, state, petId: () => 'main' });
    await alerts.accept(snapshot());
    assert.equal(view(state).error, 'state-load-failed');
    assert.equal(await readFile(file, 'utf8'), 'broken');
    assert.equal(snapshotSchema.safeParse(snapshot({ decisions: Array(513).fill({}) })).success, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('2048 tombstone 不逐出旧确认，容量满时新确认拒绝且提醒保留', async () => {
  const { dir, file, state } = await fixture();
  try {
    const oldId = makeAlertId('decision', ['default', 'local-1', 'req-1']);
    const dismissed = [oldId, ...Array.from({ length: 2047 }, (_, index) => makeAlertId('cron', [String(index)]))];
    const initial = { stateVersion: 1, dismissed, pending: [], baselineProfiles: ['default'] };
    await writeFile(file, JSON.stringify(initial));
    const alerts = createHermesAlerts({ file, state, petId: () => 'main' });
    await alerts.accept(snapshot());
    assert.deepEqual(view(state).alerts, []);
    const active = { profile: 'default', sessionId: 'local-1', requestId: 'new', method: 'clarify' };
    await alerts.accept(snapshot({ decisions: [...snapshot().decisions, active] }));
    assert.equal(view(state).alerts.length, 1);
    const id = view(state).alerts[0]!.id;
    const before = await readFile(file, 'utf8');
    await assert.rejects(alerts.ack(id));
    assert.equal(view(state).alerts[0]!.id, id);
    assert.equal(view(state).error, 'state-capacity-exceeded');
    assert.equal(await readFile(file, 'utf8'), before);
    const restarted = createHermesAlerts({ file, state, petId: () => 'main' });
    await restarted.accept(snapshot({ decisions: [...snapshot().decisions, active] }));
    assert.deepEqual(
      view(state).alerts.map((entry) => entry.id),
      [id],
    );
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).dismissed, dismissed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('只向需要永久确认的提醒发布剩余额度，跨预警线后重启不写入额外字段', async (t) => {
  const { dir, file, state } = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dismissed = Array.from({ length: 1947 }, (_, i) => makeAlertId('huniu', [String(i)]));
  await writeFile(file, JSON.stringify({ stateVersion: 1, dismissed, pending: [], baselineProfiles: ['default'] }));
  const options = { file, state, petId: () => 'main' };
  const alerts = createHermesAlerts(options);
  await alerts.accept(snapshot({ jobs: [job('new')] }));
  await alerts.pushHuniu('new', '示例');
  await alerts.pushExternal(ext());
  const entries = view(state).alerts;
  const external = entries.find((a) => a.title.startsWith('Claude'))!;
  assert.equal('historyRemaining' in external, false);
  assert.deepEqual(
    entries.filter((a) => a !== external).map((a) => a.historyRemaining),
    [101, 101, 101],
  );
  assert.equal(await alerts.ack(external.id), true);
  assert.equal(view(state).alerts[0]!.historyRemaining, 101);
  assert.equal(await alerts.ack(view(state).alerts[0]!.id), true);
  assert.deepEqual(
    view(state).alerts.map((a) => a.historyRemaining),
    [100, 100],
  );
  assert.ok(!JSON.stringify(view(state)).includes(dismissed[0]!));
  alerts.stop();
  const raw = await readFile(file, 'utf8');
  assert.ok(!raw.includes('historyRemaining'));
  const restarted = createHermesAlerts(options);
  await restarted.initialize();
  assert.deepEqual(
    view(state).alerts.map((a) => a.historyRemaining),
    [100, 100],
  );
  assert.equal(await readFile(file, 'utf8'), raw);
});

test('历史满额只拒绝需要永久记录的确认，精确确认外部消息仍然成功', async (t) => {
  const { dir, file, state } = await fixture();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dismissed = Array.from({ length: 2048 }, (_, i) => makeAlertId('huniu', [String(i)]));
  await writeFile(file, JSON.stringify({ stateVersion: 1, dismissed, pending: [], baselineProfiles: [] }));
  const alerts = createHermesAlerts({ file, state, petId: () => 'main' });
  await alerts.pushHuniu('new', '新消息');
  await alerts.pushExternal(ext({ source: 'windows', kind: 'task-failed' }));
  const [blocked, external] = view(state).alerts;
  assert.equal(blocked!.historyRemaining, 0);
  assert.equal(external!.historyRemaining, undefined);
  const call = async (id: string) => {
    const result = await handleHermesRoutes({ hermesAlerts: alerts } as PetRouteDeps, {
      rest: 'hermes/ack',
      method: 'POST',
      body: JSON.stringify({ id }),
      url: new URL('http://localhost'),
    });
    assert.ok(result?.kind === 'json' && result.status === 200);
    return result.obj;
  };
  assert.deepEqual(await call(blocked!.id), { ok: false, reason: 'hermes-history-full', message: '提醒确认记录已满' });
  assert.deepEqual(await call(external!.id), { ok: true });
  assert.deepEqual(view(state).alerts, [blocked]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).dismissed, dismissed);
});

test('确认路由校验精确对象与未知 id，成功仅本地确认', async () => {
  const { dir, state, alerts } = await fixture();
  try {
    await alerts.accept(snapshot());
    const deps = { hermesAlerts: alerts } as PetRouteDeps;
    const call = (body: string, method = 'POST') =>
      handleHermesRoutes(deps, { rest: 'hermes/ack', method, body, url: new URL('http://localhost') });
    const invalid = await call('{');
    const wrongMethod = await call('{}', 'GET');
    assert.equal(invalid?.kind === 'json' && invalid.status, 400);
    assert.equal(wrongMethod?.kind === 'json' && wrongMethod.status, 405);
    for (const body of [
      JSON.stringify({ id: 'x' }),
      JSON.stringify({ id: view(state).alerts[0]!.id, extra: true }),
      JSON.stringify({ id: 'hermes-cron-' + 'a'.repeat(64) }),
    ]) {
      const result = await call(body);
      assert.equal(result?.kind === 'json' && (result.obj as { ok: boolean }).ok, false);
    }
    assert.deepEqual(await call(JSON.stringify({ id: view(state).alerts[0]!.id })), {
      kind: 'json',
      status: 200,
      obj: { ok: true },
      headers: undefined,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const ext = (extra: Record<string, unknown> = {}) =>
  ({
    v: 1,
    source: 'claude',
    kind: 'decision',
    key: 'ask:s1:tu1',
    title: 'Claude 要你做决定 · dsh-pet',
    text: '用哪个方案？',
    session: 's1',
    at: 100,
    ...extra,
  }) as never;

test('外部提醒：显示原文、同 key 幂等、Hermes 快照折叠后仍保留', async () => {
  const { dir, file, state, alerts } = await fixture();
  try {
    assert.equal(await alerts.pushExternal(ext()), 'shown');
    assert.equal(await alerts.pushExternal(ext()), 'duplicate');
    await alerts.pushExternal(
      ext({
        source: 'windows',
        kind: 'task-failed',
        key: 'win:Kofi:t',
        title: 'Windows 计划任务失败 · Kofi',
        text: '',
        session: undefined,
        at: 50,
      }),
    );
    await alerts.accept(snapshot());
    const alerts1 = view(state).alerts;
    // 等决定的两类同在最前，失败在后。
    assert.deepEqual(
      alerts1
        .slice(0, 2)
        .map((a) => a.title)
        .sort(),
      ['Claude 要你做决定 · dsh-pet', 'Hermes 中“未命名”的这个任务需要你批准'],
    );
    assert.equal(alerts1[2]!.title, 'Windows 计划任务失败 · Kofi');
    const claude = alerts1.find((a) => a.title.startsWith('Claude'))!;
    assert.equal(claude.message, '用哪个方案？');
    assert.equal(claude.url, undefined);
    assert.equal(alerts1[2]!.message, '（无详情）');
    const reloaded = createHermesAlerts({ file, state: new PollStateStore(), petId: () => 'main' });
    await reloaded.initialize();
    assert.equal(await reloaded.pushExternal(ext()), 'duplicate');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('外部提醒确认后不占用永久 dismissed，会话回话清掉该会话的决定', async () => {
  const { dir, file, state, alerts } = await fixture();
  try {
    await alerts.pushExternal(ext());
    await alerts.pushExternal(ext({ key: 'ask:s1:tu2' }));
    await alerts.pushExternal(ext({ key: 'ask:s2:tu3', session: 's2' }));
    await alerts.pushExternal(ext({ kind: 'task-failed', key: 'taskfail:s1', title: 'Claude 定时任务失败 · x' }));
    const first = view(state).alerts.find((a) => a.message === '用哪个方案？')!;
    assert.equal(await alerts.ack(first.id), true);
    const disk = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(disk.dismissed, []);
    await alerts.pushExternal(ext({ key: 'ask:s1:later', text: '回话之后的新问题', at: 500 }));
    assert.equal(await alerts.resolveExternal('claude', 's1', 200), 1);
    assert.equal(await alerts.resolveExternal('windows', 's2', 999), 0);
    // 回话之后才问的新问题保留，s2 的不动，失败提醒不受回话影响。
    assert.deepEqual(
      view(state)
        .alerts.map((a) => a.message)
        .sort(),
      ['回话之后的新问题', '用哪个方案？', '用哪个方案？'].sort(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DSH inbox 端到端：来源、持久化去重、本地确认与 resolved 来源隔离', async () => {
  const { drainInbox } = await import('./pet-inbox.ts');
  const { externalSink } = await import('./hermes-alerts.ts');
  const { mkdir } = await import('node:fs/promises');
  const { dir, file, state, alerts } = await fixture();
  const inbox = join(dir, 'inbox');
  await mkdir(inbox);
  try {
    const event = {
      v: 1,
      source: 'dsh',
      kind: 'decision',
      key: 'ask:s1:tu1',
      title: '需要确认',
      text: 'DSH 问题',
      session: 's1',
      at: 100,
    };
    await writeFile(join(inbox, 'event.json'), JSON.stringify(event));
    assert.equal(await drainInbox(inbox, externalSink(alerts), 200), 1);
    assert.equal(await alerts.pushExternal(ext(event)), 'duplicate');
    const reloaded = createHermesAlerts({ file, state, petId: () => 'main' });
    await reloaded.initialize();
    assert.equal(await reloaded.pushExternal(ext(event)), 'duplicate');
    assert.equal(view(state).alerts[0]!.title, 'DSH · 需要确认');
    // Hermes 退役阶段 4（2026-11-07 授权）：DSH 提醒的“查看对话”打开 DSH 主窗口。
    assert.equal(view(state).alerts[0]!.url, 'dsh://open');
    await reloaded.pushExternal(ext());
    await reloaded.pushExternal(ext({ ...event, key: 'later', at: 500 }));
    await reloaded.pushExternal(ext({ ...event, key: 'other', session: 's2' }));
    await reloaded.pushExternal(ext({ ...event, key: 'fail', kind: 'task-failed' }));
    await writeFile(
      join(inbox, 'event.json'),
      JSON.stringify({ ...event, kind: 'resolved', title: '', text: '', at: 200 }),
    );
    assert.equal(await drainInbox(inbox, externalSink(reloaded), 200), 1);
    assert.equal(view(state).alerts.length, 4);
    assert.equal(await reloaded.resolveExternal('claude', 's1', 200), 1);
    assert.equal(view(state).alerts.length, 3);
    const failure = view(state).alerts.find((a) => a.id.startsWith('hermes-dsh-fail-'))!;
    assert.equal(await reloaded.ack(failure.id), true);
    assert.equal(view(state).alerts.length, 2);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).dismissed, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('外部提醒写盘失败不发布、不吞事件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hermes-'));
  try {
    const state = new PollStateStore();
    const alerts = createHermesAlerts({
      file: join(dir, 'h.json'),
      state,
      petId: () => 'main',
      persist: async () => {
        throw new Error('disk');
      },
    });
    await assert.rejects(alerts.pushExternal(ext()));
    assert.equal(state.read().sections.hermesAlerts?.data ?? null, null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
