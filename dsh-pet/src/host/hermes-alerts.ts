/**
 * Hermes 提醒状态所有者，所有快照与本地确认串行落盘后才发布。
 * 只拥有自己的 dismissed、pending 与初始 cron 基线，不写 Hermes。
 * 损坏状态不回退覆盖，失败只发布分类错误并保留最后成功的提醒。
 * @module dsh-pet/host/hermes-alerts
 */
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  alertId,
  alertView,
  diskSchema,
  foldSnapshot,
  HERMES_HISTORY_LIMIT,
  HUNIU_TITLE,
  isExternalKind,
  type ExternalKind,
  makeAlertId,
  snapshotSchema,
  sortPending,
  type HermesDisk,
} from './hermes-policy.ts';
import type { PollStateStore } from './state.ts';
import type { ExternalAlertSink, InboxEvent } from './pet-inbox.ts';

/** 收件事件映射到提醒类别。 */
function externalKind(event: InboxEvent): ExternalKind {
  if (event.source === 'windows') return 'win-fail';
  if (event.source === 'dsh') return event.kind === 'decision' ? 'dsh' : 'dsh-fail';
  return event.kind === 'decision' ? 'claude' : 'claude-fail';
}

/** 自有状态文件名，未启用且从未存储时不触碰共享状态。 */
export const HERMES_STATE_FILE = 'hermes-alerts-state.json';
// 512 条正文、标题等字段即使每个 UTF-16 单元转义为 6 字节，加上 2048 条确认也能放下。
const STATE_BYTES = 16 * 1024 * 1024;

/** 只有确认历史满额时，面板可以继续尝试不占历史名额的提醒。 */
export class HermesHistoryFullError extends Error {}

/** 单一实例依赖，可注入写盘以验证失败不会产生假确认。 */
export interface HermesAlertsOptions {
  readonly file: string;
  readonly state: PollStateStore;
  readonly petId: () => string;
  readonly persist?: (next: HermesDisk) => Promise<void>;
}

/** 有界读取本地 JSON 文件，防止损坏文件耗尽内存。 */
export async function readBoundedJson(file: string): Promise<unknown> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > STATE_BYTES) throw new Error('state-too-large');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('state-size-changed');
    return JSON.parse(bytes.toString('utf8', 0, size)) as unknown;
  } finally {
    await handle.close();
  }
}

/** 创建只有本地确认能力的状态服务，stop 后不再发布。 */
export function createHermesAlerts(options: HermesAlertsOptions) {
  let disk: HermesDisk | undefined;
  let queue: Promise<void> = Promise.resolve();
  // 和 PollStateStore 共用已发布的只读视图，不再常驻一份包含所有正文的 JSON。
  let lastView: unknown;
  let stale = true;
  let error: string | undefined;
  let stopped = false;
  const publish = (): void => {
    if (stopped) return;
    const historyRemaining = HERMES_HISTORY_LIMIT - (disk?.dismissed.length ?? 0);
    const view = {
      petId: options.petId(),
      alerts: (disk?.pending ?? []).map((entry) => {
        const alert = alertView(entry);
        return isExternalKind(entry.kind) ? alert : { ...alert, historyRemaining };
      }),
      stale,
      ...(error ? { error } : {}),
    };
    if (isDeepStrictEqual(view, lastView)) return;
    // 视图除 alerts 外均为标量，每条 alert 也只有标量。仅在真正发布时冻结。
    for (const alert of view.alerts) Object.freeze(alert);
    Object.freeze(view.alerts);
    lastView = Object.freeze(view);
    options.state.writeSection('hermesAlerts', view);
  };
  const fail = (code: string): void => {
    stale = true;
    error = code;
    publish();
  };
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  const load = async (): Promise<void> => {
    if (disk) return;
    try {
      disk = diskSchema.parse(await readBoundedJson(options.file));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      disk = { stateVersion: 1, dismissed: [], pending: [], baselineProfiles: [] };
    }
  };
  const persist = async (next: HermesDisk, payload: string): Promise<void> => {
    if (Buffer.byteLength(payload, 'utf8') > STATE_BYTES) throw new Error('state-too-large');
    if (options.persist) return options.persist(next);
    await mkdir(dirname(options.file), { recursive: true, mode: 0o700 });
    const tempPath = `${options.file}.${randomUUID()}.tmp`;
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(payload, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tempPath, options.file);
    } finally {
      await rm(tempPath, { force: true });
    }
  };
  const commit = async (next: HermesDisk): Promise<void> => {
    // 可选字段在构造时缺省即省略，磁盘读回也是同一形状。未变时跳过两次全量序列化。
    if (isDeepStrictEqual(next, disk)) return;
    await persist(next, JSON.stringify(next) + '\n');
    disk = next;
  };
  return {
    /** 配置变化时重选已有提醒的接收者，不改磁盘上的未读列表。 */
    refreshTarget: publish,
    /** 先读取 sticky 状态，未配置或离线也保留已记录提醒。 */
    initialize: (): Promise<void> =>
      run(async () => {
        try {
          await load();
          publish();
        } catch {
          fail('state-load-failed');
        }
      }),
    /** 子进程输出必须完整通过 schema 才可参与折叠。 */
    accept: (raw: unknown): Promise<void> =>
      run(async () => {
        if (stopped) return;
        try {
          await load();
          const snapshot = snapshotSchema.parse(raw);
          await commit(foldSnapshot(disk!, snapshot));
          stale = snapshot.incomplete;
          error = snapshot.incomplete ? 'snapshot-incomplete' : undefined;
          publish();
        } catch (cause) {
          fail(
            cause instanceof Error && cause.message === 'state-capacity-exceeded'
              ? 'state-capacity-exceeded'
              : disk
                ? 'snapshot-or-persist-failed'
                : 'state-load-failed',
          );
        }
      }),
    /** 确认仅对当前可见的精确 id 生效，写盘失败不改变内存。 */
    ack: (id: string): Promise<boolean> =>
      run(async () => {
        if (stopped || !alertId.safeParse(id).success) return false;
        try {
          await load();
          const current = disk!.pending.find((entry) => entry.id === id);
          if (!current) return false;
          // 外部提醒由生产者去重（工具调用 id / 任务状态切换），不占永久 dismissed 名额。
          const external = isExternalKind(current.kind);
          if (!external && disk!.dismissed.length >= HERMES_HISTORY_LIMIT && !disk!.dismissed.includes(id))
            throw new HermesHistoryFullError('state-capacity-exceeded');
          await commit({
            ...disk!,
            dismissed: external ? disk!.dismissed : [...new Set([...disk!.dismissed, id])],
            pending: disk!.pending.filter((entry) => entry.id !== id),
          });
          publish();
          return true;
        } catch (cause) {
          if (cause instanceof HermesHistoryFullError) {
            fail('state-capacity-exceeded');
            throw cause;
          }
          fail(disk ? 'state-persist-failed' : 'state-load-failed');
          throw new Error('hermes-local-ack-failed', { cause });
        }
      }),
    /** 虎妞转发的一条消息：同 ID 幂等，已确认过的不再出现，写盘成功后才发布。 */
    pushHuniu: (messageId: string, text: string): Promise<'shown' | 'duplicate'> =>
      run(async () => {
        if (stopped) throw new Error('stopped');
        await load();
        const id = makeAlertId('huniu', [messageId]);
        if (disk!.dismissed.includes(id) || disk!.pending.some((entry) => entry.id === id)) return 'duplicate';
        if (disk!.pending.length >= 512) throw new Error('state-capacity-exceeded');
        await commit(
          diskSchema.parse({
            ...disk!,
            pending: sortPending([
              ...disk!.pending,
              { id, profile: 'default', kind: 'huniu', title: HUNIU_TITLE, message: text, at: Date.now() },
            ]),
          }),
        );
        publish();
        return 'shown';
      }),
    /** 收件目录事件：同 source+key 幂等，写盘成功后才发布。 */
    pushExternal: (event: InboxEvent): Promise<'shown' | 'duplicate'> =>
      run(async () => {
        if (stopped) throw new Error('stopped');
        await load();
        const kind = externalKind(event);
        const id = makeAlertId(kind, [event.source, event.key]);
        if (disk!.dismissed.includes(id) || disk!.pending.some((entry) => entry.id === id)) return 'duplicate';
        if (disk!.pending.length >= 512) throw new Error('state-capacity-exceeded');
        await commit(
          diskSchema.parse({
            ...disk!,
            pending: sortPending([
              ...disk!.pending,
              {
                id,
                profile: 'default',
                kind,
                title: (event.source === 'dsh' && !/^dsh(?![a-z])/i.test(event.title)
                  ? `DSH · ${event.title}`
                  : event.title
                ).slice(0, 200),
                message: (event.text.trim() || '（无详情）').slice(0, 4096),
                at: event.at,
                ...(event.session ? { session: event.session } : {}),
              },
            ]),
          }),
        );
        publish();
        return 'shown';
      }),
    /** 用户已在该 Claude / DSH 会话回话：清掉该会话在回话之前的决定提醒，返回清掉的条数。 */
    resolveExternal: (source: InboxEvent['source'], session: string, at: number): Promise<number> =>
      run(async () => {
        if (stopped) throw new Error('stopped');
        await load();
        if (source !== 'claude' && source !== 'dsh') return 0;
        const keep = disk!.pending.filter(
          (entry) => !(entry.kind === source && entry.session === session && entry.at <= at),
        );
        const removed = disk!.pending.length - keep.length;
        if (removed) {
          await commit({ ...disk!, pending: keep });
          publish();
        }
        return removed;
      }),
    /** 离线不会清空已发布提醒。 */
    offline: (code = 'hermes-unavailable'): void => fail(code),
    /** 停止后迟到结果不能再写共享状态。 */
    stop: (): void => {
      stopped = true;
    },
  };
}

/** 收件目录与 Windows 巡检只拿到这两个写入口。 */
export function externalSink(alerts: {
  pushExternal: ExternalAlertSink['push'];
  resolveExternal: ExternalAlertSink['resolve'];
}): ExternalAlertSink {
  return {
    push: (event) => alerts.pushExternal(event),
    resolve: (source, session, at) => alerts.resolveExternal(source, session, at),
  };
}

/** 路由只依赖精确本地确认，不获得任何 Hermes mutation 能力。 */
export type HermesAlerts = ReturnType<typeof createHermesAlerts>;
