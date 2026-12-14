/**
 * 报警收件箱（右键菜单「报警收件箱」面板的数据）：只读 SRE 收件箱的看板文件，外加本机审计标记。
 *
 * 看板 `board.json` 由收件箱的巡检脚本（`D:\App\task-autofix\hermes_watch.py`）每分钟原子重写，
 * 这里只读不改；审计标记写在同目录 `reviewed.json`（`{"<报警文件名>": <标记时 epoch 毫秒>}`），
 * 巡检脚本不读也不改它。契约见收件箱目录的 README.md「看板」一节。
 * 审计标记的读改写只在本进程内串行：只支持一个写者（独立应用）；DSH 插件形态与独立应用同时开面板标记可能互相覆盖。
 * 目录可用用户根下 `sre-alerts.jsonc` 的 `dir` 覆盖。不启动、不重试、不改任何报警或处理会话。
 * @module dsh-pet/host/sre-alerts
 */
import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readJsonc } from './config/jsonc.ts';

export const SRE_ALERTS_CONFIG_FILE = 'sre-alerts.jsonc';
export const DEFAULT_SRE_WAKE_DIR = 'D:\\App\\task-autofix\\sre-wake';
const BOARD_FILE = 'board.json';
const REVIEWED_FILE = 'reviewed.json';
/** 看板超过这么久没更新，说明巡检停了，面板要提示。 */
export const BOARD_STALE_MS = 5 * 60_000;
/** 审计标记最多保留条数（按标记时间留最新的）。 */
const REVIEWED_MAX = 2000;

/** 报警文件名：巡检脚本按 `<来源>-<sha 前缀>.json` 命名，只认这个形状，防止拼进路径。 */
export const alertFile = z.string().regex(/^[A-Za-z0-9_.-]{1,200}\.json$/);

const configSchema = z.object({ dir: z.string().min(1).max(260).optional() }).strict();

const itemSchema = z.object({
  file: alertFile,
  phase: z.enum(['queued', 'running', 'finished', 'legacy']),
  result: z.string().max(40).nullable(),
  title: z.string().max(300),
  source: z.string().max(80),
  key: z.string().max(300),
  at: z.string().max(60),
  body: z.string().max(4000),
  uuid: z.string().max(60).nullable(),
  started: z.number().nullable(),
  finished: z.number().nullable(),
  summary: z.string().max(1200),
  resume: z.string().max(400).nullable(),
});
type BoardItem = z.infer<typeof itemSchema>;

const boardSchema = z.object({ v: z.literal(1), updated: z.number(), items: z.array(z.unknown()).max(1000) });
const reviewedSchema = z.record(alertFile, z.number());

/** 面板上的状态标签：code 给样式用，label 是显示文字。 */
export type AlertStatusCode = 'queued' | 'running' | 'review' | 'needs-you' | 'unfixed' | 'resolved' | 'legacy';
const LABELS: Record<AlertStatusCode, string> = {
  queued: '排队中',
  running: '处理中',
  review: '待审计',
  'needs-you': '需要你',
  unfixed: '未处理完',
  resolved: '已解决',
  legacy: '旧记录',
};

/**
 * 由处理阶段、会话结论和审计标记得出状态标签。
 * 会话说「已处理」只算待审计；老大标过已审计才算已解决。没有会话记录的旧报警（Orca 时代）只标旧记录。
 */
export function alertStatus(item: Pick<BoardItem, 'phase' | 'result'>, reviewed: boolean): AlertStatusCode {
  if (item.phase === 'queued') return 'queued';
  if (item.phase === 'running') return 'running';
  if (item.phase === 'legacy') return 'legacy';
  if (reviewed) return 'resolved';
  if (item.result === '已处理') return 'review';
  if (item.result === '需要虎哥') return 'needs-you';
  return 'unfixed';
}

export interface SreAlertView extends BoardItem {
  readonly reviewed: boolean;
  readonly status: { readonly code: AlertStatusCode; readonly label: string };
}

export interface SreAlertsSnapshot {
  /** 看板读到了没有；false 时 message 说明原因。 */
  readonly available: boolean;
  readonly message?: string;
  /** 看板最后更新时间（epoch 毫秒）。 */
  readonly updatedAt: number | null;
  /** 看板超过 5 分钟没更新：巡检可能停了。 */
  readonly stale: boolean;
  /** 等老大看的条数（待审计 + 需要你 + 未处理完）。 */
  readonly attention: number;
  /** 排队中 + 处理中。 */
  readonly active: number;
  readonly items: readonly SreAlertView[];
}

export interface SreAlerts {
  snapshot(): Promise<SreAlertsSnapshot>;
  /** 标记或取消审计；报警不在看板里返回 false。 */
  review(file: string, reviewed: boolean): Promise<boolean>;
}

/** 看板文件不存在（区别于读坏了）。 */
class BoardMissing extends Error {}

/** 读 JSON 文件；不存在返回 undefined，其余错误照抛。 */
async function readJson(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
}

/**
 * 建报警收件箱服务。
 * @param options.userRoot - 插件用户根（找 `sre-alerts.jsonc`）。
 * @param options.dir - 测试用：直接指定收件箱目录，跳过配置文件。
 * @param options.now - 测试用时钟。
 */
export function createSreAlerts(options: { userRoot: string; dir?: string; now?: () => number }): SreAlerts {
  const now = options.now ?? Date.now;
  /** 审计标记的读改写串行，两次点击不会互相覆盖。 */
  let chain: Promise<unknown> = Promise.resolve();

  async function wakeDir(): Promise<string> {
    if (options.dir) return options.dir;
    try {
      const raw = readJsonc(join(options.userRoot, SRE_ALERTS_CONFIG_FILE));
      const parsed = configSchema.safeParse(raw ?? {});
      if (parsed.success && parsed.data.dir) return parsed.data.dir;
    } catch {
      // 配置坏了就用默认目录；面板照常可用
    }
    return DEFAULT_SRE_WAKE_DIR;
  }

  /** 读审计标记，展示用：读不出来当作没标过，面板照常显示。 */
  async function readReviewed(dir: string): Promise<Record<string, number>> {
    try {
      return await readReviewedStrict(dir);
    } catch {
      return {};
    }
  }

  /**
   * 读审计标记，写之前用：只有文件不存在才算空表；读失败（被占用、内容坏了）一律抛出、不写，
   * 否则一次瞬时读失败就会把之前所有标记覆盖掉。
   */
  async function readReviewedStrict(dir: string): Promise<Record<string, number>> {
    const raw = await readJson(join(dir, REVIEWED_FILE));
    return raw === undefined ? {} : reviewedSchema.parse(raw);
  }

  async function readBoard(dir: string): Promise<{ updated: number; items: BoardItem[] }> {
    const raw = await readJson(join(dir, BOARD_FILE));
    if (raw === undefined) throw new BoardMissing();
    const parsed = boardSchema.parse(raw);
    const items: BoardItem[] = [];
    for (const raw of parsed.items) {
      const item = itemSchema.safeParse(raw);
      if (item.success) items.push(item.data);
    }
    return { updated: parsed.updated * 1000, items };
  }

  return {
    async snapshot() {
      const dir = await wakeDir();
      let board: { updated: number; items: BoardItem[] };
      try {
        board = await readBoard(dir);
      } catch (error) {
        return {
          available: false,
          message: error instanceof BoardMissing ? '还没有看板文件（巡检脚本没在写 board.json）' : '看板文件读不出来',
          updatedAt: null,
          stale: true,
          attention: 0,
          active: 0,
          items: [],
        };
      }
      const reviewed = await readReviewed(dir);
      const items = board.items.map((item): SreAlertView => {
        const isReviewed = typeof reviewed[item.file] === 'number';
        const code = alertStatus(item, isReviewed);
        return { ...item, reviewed: isReviewed, status: { code, label: LABELS[code] } };
      });
      const count = (codes: AlertStatusCode[]) => items.filter((i) => codes.includes(i.status.code)).length;
      return {
        available: true,
        updatedAt: board.updated,
        stale: now() - board.updated > BOARD_STALE_MS,
        attention: count(['review', 'needs-you', 'unfixed']),
        active: count(['queued', 'running']),
        items,
      };
    },

    review(file, reviewed) {
      const run = chain.then(async () => {
        if (!alertFile.safeParse(file).success) return false;
        const dir = await wakeDir();
        const board = await readBoard(dir);
        if (!board.items.some((i) => i.file === file)) return false;
        const marks = await readReviewedStrict(dir);
        if (reviewed) marks[file] = now();
        else delete marks[file];
        const kept = Object.fromEntries(
          Object.entries(marks)
            .sort((a, b) => b[1] - a[1])
            .slice(0, REVIEWED_MAX),
        );
        const out = join(dir, REVIEWED_FILE);
        const tmp = `${out}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify(kept), 'utf8');
          await rename(tmp, out);
        } catch (error) {
          await rm(tmp, { force: true });
          throw error;
        }
        return true;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
