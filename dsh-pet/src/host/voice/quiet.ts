/**
 * 免打扰判定：剪映在运行时，大肥鱼不出声（朗读与点击音效），气泡照常显示。
 *
 * 只在快要出声时查一次进程列表，没有常驻轮询；结果短暂复用，并发询问共用同一次查询。
 * 查不到时按「照常出声」处理：漏静音一次，好过把提醒悄悄吞掉。
 * @module dsh-pet/src/host/voice/quiet
 */
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

/** 剪映专业版主进程；关掉窗口后可能还留着的托盘进程 `JianyingProTray.exe` 不算在运行。 */
const EDITOR_IMAGE = 'JianyingPro.exe';
/** 查询结果的有效期（ms）：开关剪映后最多这么久生效。 */
const TTL_MS = 3_000;
/** 单次查询上限（ms）；平时约 0.6 秒。 */
const QUERY_TIMEOUT_MS = 5_000;

/**
 * 造免打扰判定。
 * @param options - `execute`、`now` 供测试注入；非 Windows 且未注入时恒为不静音。
 * @returns 询问函数：剪映在运行时为 true，从不 reject。
 */
export function createQuietCheck(
  options: {
    execute?: typeof execFile;
    now?: () => number;
    log?: { warn?(message: string): void };
  } = {},
): () => Promise<boolean> {
  if (process.platform !== 'win32' && !options.execute) return async () => false;
  const execute = options.execute ?? execFile;
  const now = options.now ?? Date.now;
  const tasklist = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe');
  let cached: { at: number; quiet: boolean } | undefined;
  let pending: Promise<boolean> | undefined;

  const query = (): Promise<boolean> =>
    new Promise<string>((resolve, reject) => {
      // 起进程失败可能同步抛出（系统内存不足等），在 Promise 里会变成 reject，与回调报错同一路处理
      execute(
        tasklist,
        ['/FI', `IMAGENAME eq ${EDITOR_IMAGE}`, '/FO', 'CSV', '/NH'],
        { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      );
    }).then(
      (stdout) => stdout.toLowerCase().includes(`"${EDITOR_IMAGE.toLowerCase()}"`),
      (error: unknown) => {
        options.log?.warn?.(`[dsh-pet] quiet check failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      },
    );

  return () => {
    if (cached && now() - cached.at < TTL_MS) return Promise.resolve(cached.quiet);
    pending ??= query().then((quiet) => {
      cached = { at: now(), quiet };
      pending = undefined;
      return quiet;
    });
    return pending;
  };
}
