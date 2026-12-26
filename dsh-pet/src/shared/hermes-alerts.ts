/** Hermes 提醒的快照边界与安全链接判定，两端共用，不参与 DSH 会话切换。 */
import type { StateLeaf } from './state.ts';
import { safeHermesUrl } from '../../runtime/electron-helper/hermes-url.js';

/** 共用 renderer 与主进程的外链白名单。 */
export { safeHermesUrl };

/** 一条本地提醒，确认不代表批准或拒绝任务。 */
export interface HermesAlert {
  readonly id: string;
  readonly title: string;
  readonly message: string;
  readonly url?: string;
  /** 只随需要永久确认的条目返回。外部提醒和旧版宿主没有此字段。 */
  readonly historyRemaining?: number;
}

/** 宿主提供的当前快照，stale 时保留提醒但禁止确认。 */
export interface HermesAlerts {
  readonly petId: string;
  readonly alerts: readonly HermesAlert[];
  readonly stale: boolean;
  readonly error?: string;
}

/** 收窄完整快照，非法条目不进入视图，非法链接只禁用查看。 */
export function readHermesAlerts(leaf: StateLeaf | undefined): HermesAlerts | null {
  const raw = leaf?.data;
  if (!raw || typeof raw !== 'object') return null;
  const snapshot = raw as Record<string, unknown>;
  if (
    typeof snapshot.petId !== 'string' ||
    !snapshot.petId ||
    snapshot.petId.length > 512 ||
    !Array.isArray(snapshot.alerts) ||
    snapshot.alerts.length > 1000 ||
    typeof snapshot.stale !== 'boolean'
  )
    return null;
  const alerts: HermesAlert[] = [];
  const ids = new Set<string>();
  for (const rawAlert of snapshot.alerts) {
    if (!rawAlert || typeof rawAlert !== 'object') continue;
    const alert = rawAlert as Record<string, unknown>;
    if (
      typeof alert.id !== 'string' ||
      !alert.id ||
      alert.id.length > 512 ||
      ids.has(alert.id) ||
      typeof alert.title !== 'string' ||
      !alert.title ||
      alert.title.length > 2048 ||
      typeof alert.message !== 'string' ||
      alert.message.length > 16384
    )
      continue;
    ids.add(alert.id);
    const left = alert.historyRemaining;
    alerts.push({
      id: alert.id,
      title: alert.title,
      message: alert.message,
      url: safeHermesUrl(alert.url),
      ...(typeof left === 'number' && Number.isSafeInteger(left) && left >= 0 ? { historyRemaining: left } : {}),
    });
  }
  return {
    petId: snapshot.petId,
    alerts,
    stale: snapshot.stale,
    ...(typeof snapshot.error === 'string' ? { error: snapshot.error.slice(0, 512) } : {}),
  };
}

/** 只为目标宠物给出全部提醒，锁定时为空（不占槽），不生成任何本地提醒。 */
export function selectHermesAlerts(
  snapshot: HermesAlerts | null | undefined,
  petId: string,
  locked: boolean,
): readonly HermesAlert[] {
  return !locked && snapshot?.petId === petId ? snapshot.alerts : [];
}

/** 当前显示的一条及其位置（index 从 0 起）。 */
export interface HermesAlertPage {
  readonly alert: HermesAlert;
  readonly index: number;
  readonly count: number;
}

/**
 * 提醒翻页的位置（用户 2026-12-25：上一条 / 下一条来回切）。只记位置和看过哪些，不确认、不删除。
 * 由调用方持有，面板因待办或锁定重建后仍停在原来那条。
 */
export function createHermesAlertPager() {
  let alerts: readonly HermesAlert[] = [];
  let index = 0;
  const seen = new Set<string>();
  const page = (): HermesAlertPage | null => {
    const alert = alerts[index];
    if (!alert) return null;
    seen.add(alert.id);
    return { alert, index, count: alerts.length };
  };
  return {
    /** 换成最新列表：停在原来那条；更靠前的新提醒先显示；原来那条没了就去第一条没看过的，都看过则就近。 */
    sync(next: readonly HermesAlert[]): HermesAlertPage | null {
      const current = alerts[index]?.id;
      alerts = next;
      const ids = new Set(next.map((alert) => alert.id));
      for (const id of seen) if (!ids.has(id)) seen.delete(id);
      const at = next.findIndex((alert) => alert.id === current);
      const unseen = next.findIndex((alert) => !seen.has(alert.id));
      if (unseen >= 0 && (at < 0 || unseen < at)) index = unseen;
      else index = at >= 0 ? at : Math.max(0, Math.min(index, next.length - 1));
      return page();
    },
    /** 前后移动，到两端为止。 */
    move(delta: number): HermesAlertPage | null {
      index = Math.max(0, Math.min(index + delta, alerts.length - 1));
      return page();
    },
    /** 仍在列表里、已经显示过的提醒 id，按列表顺序。 */
    viewed: (): string[] => alerts.map((alert) => alert.id).filter((id) => seen.has(id)),
  };
}

/** 见 {@link createHermesAlertPager}。 */
export type HermesAlertPager = ReturnType<typeof createHermesAlertPager>;
