/** Hermes 提醒的共用 DOM 内容，持有单次确认请求，不隐藏条目、不改宿主快照。 */
import { ROUTE_PATH } from './constants.ts';
import { safeHermesUrl, type HermesAlert, type HermesAlertPage, type HermesAlertPager } from './hermes-alerts.ts';
import { stopAlertSpeech } from './voice.ts';
import { MARKDOWN_LITE_CSS, markdownToCopy, renderMarkdownLite } from './markdown-lite.ts';

type AckResult = 'ok' | 'history-full' | 'failed';

/** 在途请求只活到 10 秒超时，切换待办或重挂面板不会重复确认。 */
const pendingAcks = new Map<string, Promise<AckResult>>();

async function sendAck(baseUrl: string, id: string): Promise<AckResult> {
  try {
    const response = await fetch(baseUrl + '/hermes/ack', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return 'failed';
    const data = await response.json();
    if (data?.ok === true) return 'ok';
    return data?.ok === false && data.reason === 'hermes-history-full' ? 'history-full' : 'failed';
  } catch {
    return 'failed';
  }
}

function acknowledge(baseUrl: string, id: string): Promise<AckResult> {
  const key = JSON.stringify([baseUrl, id]);
  const current = pendingAcks.get(key);
  if (current) return current;
  const request = sendAck(baseUrl, id).finally(() => {
    pendingAcks.delete(key);
  });
  pendingAcks.set(key, request);
  return request;
}

/** 虎妞转发条目的宿主标题（与 host/hermes-policy.ts 的 HUNIU_TITLE 一致）。 */
const HUNIU_TITLE = '虎妞';

/** 只借用已有提醒的状态行，不加新提醒，也不进入朗读和复制的正文。 */
function historyNotice(remaining: number | undefined): string {
  if (remaining === undefined || remaining > 100) return '';
  if (remaining === 0) return '确认记录已满，虎妞和 Hermes 暂不能确认。请联系维护者备份并扩容。';
  return `确认记录仅剩 ${remaining} 条，请联系维护者扩容。`;
}

/**
 * 气泡标题：沿用当前版本的「老大，xxxx」，虎妞转发的消息为「虎妞说：」。
 * 标题已带来源（Hermes / Claude / Windows / DSH）时不再加「Hermes · 」前缀。只改显示，不改宿主快照与状态文件。
 *
 * @param title - 宿主给的原始标题。
 * @param position - 多条时的位置（如 `2/5`），空则不标。
 */
export function hermesTitle(title: string, position = ''): string {
  const t = title.trim();
  if (t === HUNIU_TITLE) return `虎妞说${position ? `（${position}）` : ''}：`;
  const sourced = /^(hermes|claude|windows|dsh)(?![a-z])/i.test(t) ? t : `Hermes · ${t}`;
  return `老大，${sourced}${position ? ` (${position})` : ''}`;
}

/** 女仆风提醒气泡：奶油底、蓝色蕾丝虚线边、胶囊按钮，配大肥鱼的蓝白女仆装。
 *  字体默认继承气泡的 --dsh-pet-font-family（默认随包软糖体）；唯独正文按用户 2026-11-06 要求改用系统正常字体，降低阅读成本。
 *  软糖体只有一个字重，强行加粗会被浏览器假粗体糊成一团，所以层级只靠字号和颜色区分。
 *  网页 .dsh-pet-bubble 与桌面 .pet-bubble 两端基础类不同，并列写；用 :has 识别装着本面板的气泡，
 *  不需要两端各自切换气泡类名。尺寸全部锚气泡字号 --f，随宠物大小与字号设置等比缩放。 */
export const HERMES_ALERT_CSS = [
  '.dsh-pet-bubble:has(>.dsh-pet-hermes),.pet-bubble:has(>.dsh-pet-hermes){',
  'background:#fffaf2;color:#24305e;border:calc(var(--f)*0.1) dashed #b9c2e4;',
  'padding:calc(var(--f)*0.55) calc(var(--f)*0.7);border-radius:calc(var(--f)*0.95);cursor:default}',
  '.dsh-pet-bubble:has(>.dsh-pet-hermes)::after,.pet-bubble:has(>.dsh-pet-hermes)::after{',
  'border-top-color:#fffaf2;bottom:calc(var(--f)*-0.42)}',
  '.dsh-pet-hermes{max-height:16em;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;pointer-events:auto;',
  'display:flex;flex-direction:column;gap:calc(var(--f)*0.2);line-height:1.45}',
  '.dsh-pet-hermes-title{font-weight:400;font-size:calc(var(--f)*0.88);color:#24305e}',
  '.dsh-pet-hermes-msg{font-family:"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Segoe UI",sans-serif;font-size:calc(var(--f)*0.7);color:#2c3f86;white-space:pre-wrap;overflow-wrap:anywhere;max-height:calc(var(--f)*9);overflow-y:auto}',
  // 用户 2026-12-11：标题和正文要能拖选复制；宿主页面整体是 user-select:none，这里单独放开。
  '.dsh-pet-hermes-title,.dsh-pet-hermes-msg{-webkit-user-select:text;user-select:text;cursor:text}',
  '.dsh-pet-hermes-title::selection,.dsh-pet-hermes-msg ::selection,.dsh-pet-hermes-msg::selection{background:#c9d4f5;color:#1b2756}',
  // 复制是按钮行最右端的小圆图标（用户 2026-12-11：文字按钮太大挡操作，图标不占它们的位置）。
  '.dsh-pet-hermes-copy{margin-left:auto;align-self:center;display:flex;align-items:center;justify-content:center;flex:none;',
  'width:calc(var(--f)*1.15);height:calc(var(--f)*1.15);padding:0;border:none;border-radius:999px;',
  'background:transparent;color:#8a94bd;opacity:.6;cursor:pointer;transition:opacity .15s ease,background .15s ease}',
  '.dsh-pet-hermes-copy:hover{opacity:1;background:#e9ecf7;color:#2c3f86}',
  '.dsh-pet-hermes-copy.is-done{opacity:1;color:#2f8a4e}',
  '.dsh-pet-hermes-copy.is-failed{opacity:1;color:#b5523b}',
  '.dsh-pet-hermes-copy:focus-visible{outline:calc(var(--f)*0.08) solid #6d86d8;outline-offset:0}',
  '.dsh-pet-hermes-copy svg{width:58%;height:58%;display:block}',
  '.dsh-pet-hermes-status{font-size:calc(var(--f)*0.62);color:#b5523b}',
  // 状态行是 aria-live 区，不能 display:none；空的时候只抵消 flex 间距。
  '.dsh-pet-hermes-status:empty{margin-top:calc(var(--f)*-0.2)}',
  '.dsh-pet-hermes-actions{display:flex;flex-wrap:wrap;gap:calc(var(--f)*0.35);margin-top:calc(var(--f)*0.3)}',
  '.dsh-pet-hermes-btn{font:inherit;font-weight:400;font-size:calc(var(--f)*0.68);line-height:1.3;cursor:pointer;',
  'border:none;border-radius:999px;padding:calc(var(--f)*0.22) calc(var(--f)*0.7);',
  'background:#e9ecf7;color:#2c3f86;transition:background .15s ease,transform .1s ease}',
  '.dsh-pet-hermes-btn:hover{background:#dce1f3}',
  '.dsh-pet-hermes-btn.is-primary{background:#2c3f86;color:#fffaf2}',
  '.dsh-pet-hermes-btn.is-primary:hover{background:#3a51a4}',
  '.dsh-pet-hermes-btn:active{transform:scale(.96)}',
  '.dsh-pet-hermes-btn:focus-visible{outline:calc(var(--f)*0.08) solid #6d86d8;outline-offset:calc(var(--f)*0.06)}',
  '.dsh-pet-hermes-btn:disabled{opacity:.45;cursor:default;transform:none}',
].join('');

/** 每页只注入一次提醒样式。 */
function injectHermesAlertCss(): void {
  if (typeof document === 'undefined') return;
  if (document.querySelector('style[data-plugin-css="dsh-pet/hermes-alert"]') !== null) return;
  const tag = document.createElement('style');
  tag.setAttribute('data-plugin-css', 'dsh-pet/hermes-alert');
  tag.textContent = HERMES_ALERT_CSS + MARKDOWN_LITE_CSS;
  document.head.appendChild(tag);
}

/** 快照决定内容，调用方决定可见性及打开链接的运行时能力。 */
export interface HermesAlertView {
  readonly alerts: readonly HermesAlert[];
}

/** 复制图标的三种状态：复制（两张叠放的纸）、已复制（对勾）、失败（叉）。 */
const COPY_ICONS = {
  copy: ['M9 9h10v12H9z', 'M5 15V3h10'],
  done: ['M4 12.5l5 5L20 6.5'],
  failed: ['M6 6l12 12', 'M18 6L6 18'],
} as const;

function paintCopyIcon(button: HTMLButtonElement, kind: keyof typeof COPY_ICONS): void {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of COPY_ICONS[kind]) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
  }
  button.replaceChildren(svg);
  const label = kind === 'done' ? '已复制' : kind === 'failed' ? '复制失败' : '复制';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.classList.toggle('is-done', kind === 'done');
  button.classList.toggle('is-failed', kind === 'failed');
}

/** 网页端默认的复制：异步剪贴板接口，失败（无焦点、无权限）返回 false。 */
async function copyWithNavigator(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** 复制按钮写进剪贴板的内容：标题一行 + 去掉 Markdown 符号的正文（链接保留网址）。 */
export function hermesCopyText(alert: Pick<HermesAlert, 'title' | 'message'>): string {
  const body = markdownToCopy(alert.message);
  return body ? `${hermesTitle(alert.title)}\n${body}` : hermesTitle(alert.title);
}

/** 建立可更新的提醒内容，卸载后迟到的响应不写 DOM。 */
export function createHermesAlertPanel(options: {
  open: (url: string) => void;
  /** 翻页位置由调用方持有，面板重建后不回到第一条。 */
  pager: HermesAlertPager;
  /** 翻页后通知调用方（桌面端要重新摆放气泡并朗读新的一条）。 */
  onNavigate?: () => void;
  baseUrl?: string;
  /** 写剪贴板；桌面端交给主进程（不依赖窗口焦点），省略时用 navigator.clipboard。 */
  copy?: (text: string) => boolean | Promise<boolean>;
}) {
  injectHermesAlertCss();
  const el = document.createElement('section');
  el.className = 'dsh-pet-hermes';
  el.setAttribute('aria-label', 'Hermes 提醒');
  const title = document.createElement('strong');
  title.className = 'dsh-pet-hermes-title';
  const message = document.createElement('div');
  message.className = 'dsh-pet-hermes-msg';
  const status = document.createElement('div');
  status.className = 'dsh-pet-hermes-status';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'dsh-pet-hermes-btn is-primary';
  open.textContent = '查看对话';
  const prev = document.createElement('button');
  prev.type = 'button';
  prev.className = 'dsh-pet-hermes-btn';
  prev.textContent = '上一条';
  // 「下一条」到最后一条变成「知道了」，同一个按钮，位置不动。
  const next = document.createElement('button');
  next.type = 'button';
  next.className = 'dsh-pet-hermes-btn';
  next.textContent = '知道了';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'dsh-pet-hermes-copy';
  paintCopyIcon(copy, 'copy');
  const actions = document.createElement('div');
  actions.className = 'dsh-pet-hermes-actions';
  actions.append(open, prev, next, copy);
  el.append(title, message, status, actions);
  let page: HermesAlertPage | null = null;
  // 在途这批只认持续留在队列里的条目，离队后同 id 再出现属于下一次事件。
  let pending: Set<string> | null = null;
  const acknowledged = new Set<string>();
  const historyFull = new Set<string>();
  let lastRemaining: number | undefined;
  let error = '';
  let disposed = false;
  let renderedMessage: string | null = null;
  let copiedTimer: ReturnType<typeof setTimeout> | null = null;
  // 正文里的链接与「查看对话」走同一条打开路径（桌面端主进程再校验协议后交系统浏览器）。
  const openLink = (href: string): void => {
    try {
      options.open(href);
    } catch {
      error = '无法打开链接';
      paint();
    }
  };
  const controller = new AbortController();
  // 只隔离事件，不 preventDefault，保留按钮的键盘激活及焦点行为。
  for (const name of ['pointerdown', 'pointerup', 'click', 'contextmenu']) {
    el.addEventListener(name, (event) => event.stopPropagation(), { signal: controller.signal });
  }
  const isLast = (): boolean => !!page && page.index === page.count - 1;
  /** 只请求看过且仍可确认的条目，不重复提交宿主已明确拒绝的满额项。 */
  const unconfirmed = (): string[] =>
    options.pager.viewed().filter((id) => !acknowledged.has(id) && !historyFull.has(id));
  function paint(): void {
    if (!page || disposed) return;
    const { alert, index, count } = page;
    title.textContent = hermesTitle(alert.title, count > 1 ? `${index + 1}/${count}` : '');
    // 正文按 Markdown 安全渲染（用户 2026-12-11：别再露星号和 [文字](链接) 原文）；只在内容变了时重建，
    // 免得每次状态刷新都把用户正在点的链接节点换掉。
    if (renderedMessage !== alert.message) {
      renderedMessage = alert.message;
      renderMarkdownLite(message, renderedMessage, openLink);
    }
    const done = isLast() && !unconfirmed().length;
    // 操作结果优先。重复渲染时不重写相同的 aria-live 文本。
    const full = historyFull.has(alert.id) || (done && historyFull.size > 0);
    const hint = full
      ? '确认记录已满，未确认的提醒已保留。请联系维护者备份并扩容。'
      : done
        ? '已确认，等待同步'
        : historyNotice(alert.historyRemaining);
    const text = error || hint;
    if (status.textContent !== text) status.textContent = text;
    open.disabled = !safeHermesUrl(alert.url);
    prev.hidden = count < 2;
    prev.disabled = !!pending || index === 0;
    next.disabled = !!pending || done;
    next.textContent = pending ? '确认中…' : isLast() ? '知道了' : '下一条';
  }
  /** 换到另一条：清掉上一条的报错，正文回到开头。 */
  function show(to: HermesAlertPage | null): void {
    const changed = page?.alert.id !== to?.alert.id;
    // 手动翻页、插队和撤回都在这里换页，连尚未合成完的上一条也要停。
    if (changed && page) stopAlertSpeech(page.alert.id);
    page = to;
    if (changed) error = '';
    paint();
    if (changed) message.scrollTop = 0;
  }
  function turn(delta: number): void {
    if (!page || pending) return;
    show(options.pager.move(delta));
    options.onNavigate?.();
  }
  /** 历史满额只影响需要永久记录的提醒，其余错误停下并允许重试。 */
  async function acknowledgeViewed(): Promise<void> {
    if (!page || pending || !unconfirmed().length) return;
    // 用户 2026-11-08 要求：点「知道了」立即停掉这一条的语音，不等确认请求回来。
    const current = page.alert.id;
    stopAlertSpeech(current);
    pending = new Set(unconfirmed());
    error = '';
    paint();
    let ok = true;
    for (const id of pending) {
      const before = lastRemaining;
      const result = await acknowledge(options.baseUrl ?? ROUTE_PATH, id);
      if (!pending.has(id)) continue;
      if (result === 'failed') {
        ok = false;
        break;
      }
      // 快照可能比响应先到：已经移除的不记，免得同一 id 再来时被当成确认过。
      if (result === 'history-full') {
        // 请求在途时已恢复额度的快照优先，保留重试机会。
        if ((lastRemaining ?? 0) <= (before ?? 0)) historyFull.add(id);
      } else acknowledged.add(id);
    }
    pending = null;
    if (page?.alert.id === current) error = ok ? '' : '确认失败，请重试';
    paint();
  }
  open.addEventListener(
    'click',
    () => {
      const url = safeHermesUrl(page?.alert.url);
      if (!url) return;
      try {
        options.open(url);
      } catch {
        error = '无法打开对话';
        paint();
      }
    },
    { signal: controller.signal },
  );
  copy.addEventListener(
    'click',
    () => {
      if (!page) return;
      const text = hermesCopyText(page.alert);
      void Promise.resolve()
        .then(() => (options.copy ?? copyWithNavigator)(text))
        .catch(() => false)
        .then((ok) => {
          if (disposed) return;
          paintCopyIcon(copy, ok ? 'done' : 'failed');
          if (copiedTimer) clearTimeout(copiedTimer);
          copiedTimer = setTimeout(() => {
            copiedTimer = null;
            if (!disposed) paintCopyIcon(copy, 'copy');
          }, 1500);
        });
    },
    { signal: controller.signal },
  );
  prev.addEventListener('click', () => turn(-1), { signal: controller.signal });
  next.addEventListener(
    'click',
    (event) => {
      if (!isLast()) turn(1);
      // 双击「下一条」时第二下会落在刚变出来的「知道了」上，不能把还没看的最后一条收掉。
      else if (event.detail <= 1) void acknowledgeViewed();
    },
    { signal: controller.signal },
  );
  return {
    el,
    /** 灌入最新列表，返回当前显示的那一条。 */
    update(view: HermesAlertView): HermesAlert | null {
      const to = options.pager.sync(view.alerts);
      // 扩容后同一条也能重试。重复渲染旧快照或翻到外部提醒时不重设拒绝记录。
      const remaining = view.alerts.find((a) => a.historyRemaining !== undefined)?.historyRemaining;
      if (remaining !== undefined && remaining > (lastRemaining ?? 0)) historyFull.clear();
      lastRemaining = remaining;
      // 同一会话再次失败会用回同一个 id，离开过列表就不算确认过。
      const ids = new Set(view.alerts.map((alert) => alert.id));
      if (pending) for (const id of pending) if (!ids.has(id)) pending.delete(id);
      for (const id of acknowledged) if (!ids.has(id)) acknowledged.delete(id);
      for (const id of historyFull) if (!ids.has(id)) historyFull.delete(id);
      show(to);
      return page?.alert ?? null;
    },
    dispose(): void {
      disposed = true;
      if (page) stopAlertSpeech(page.alert.id);
      if (copiedTimer) clearTimeout(copiedTimer);
      controller.abort();
      el.remove();
    },
  };
}
