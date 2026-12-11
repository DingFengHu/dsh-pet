/** Hermes 提醒的共用 DOM 内容，持有单次确认请求，不隐藏条目、不改宿主快照。 */
import { ROUTE_PATH } from './constants.ts';
import { postAction } from './state.ts';
import { safeHermesUrl, type HermesAlert } from './hermes-alerts.ts';
import { stopAlertSpeech } from './voice.ts';
import { MARKDOWN_LITE_CSS, markdownToCopy, renderMarkdownLite } from './markdown-lite.ts';

/** 在途请求只活到 10 秒超时，切换待办或重挂面板不会重复确认。 */
const pendingAcks = new Map<string, Promise<boolean>>();

function acknowledge(baseUrl: string, id: string): Promise<boolean> {
  const key = JSON.stringify([baseUrl, id]);
  const current = pendingAcks.get(key);
  if (current) return current;
  const request = postAction(baseUrl + '/hermes/ack', { id }, AbortSignal.timeout(10000)).finally(() => {
    pendingAcks.delete(key);
  });
  pendingAcks.set(key, request);
  return request;
}

/** 虎妞转发条目的宿主标题（与 host/hermes-policy.ts 的 HUNIU_TITLE 一致）。 */
const HUNIU_TITLE = '虎妞';

/**
 * 气泡标题：沿用当前版本的「老大，xxxx」，虎妞转发的消息为「虎妞说：」。
 * 标题已带来源（Hermes / Claude / Windows / DSH）时不再加「Hermes · 」前缀。只改显示，不改宿主快照与状态文件。
 *
 * @param title - 宿主给的原始标题。
 * @param count - 同类提醒条数，大于 1 时在标题里标出。
 */
export function hermesTitle(title: string, count = 1): string {
  const t = title.trim();
  if (t === HUNIU_TITLE) return `虎妞说${count > 1 ? `（${count} 条）` : ''}：`;
  const sourced = /^(hermes|claude|windows|dsh)(?![a-z])/i.test(t) ? t : `Hermes · ${t}`;
  return `老大，${sourced}${count > 1 ? ` (${count})` : ''}`;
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
  // 复制做成右上角的小图标（用户 2026-12-11：按钮太大挡操作）。平时半透明，悬停才显眼；标题右侧让出位置。
  '.dsh-pet-hermes{position:relative}',
  '.dsh-pet-hermes-title{padding-right:calc(var(--f)*1.1)}',
  '.dsh-pet-hermes-copy{position:absolute;top:0;right:0;display:flex;align-items:center;justify-content:center;',
  'width:calc(var(--f)*0.95);height:calc(var(--f)*0.95);padding:0;border:none;border-radius:calc(var(--f)*0.25);',
  'background:transparent;color:#8a94bd;opacity:.55;cursor:pointer;transition:opacity .15s ease,background .15s ease}',
  '.dsh-pet-hermes-copy:hover{opacity:1;background:#e9ecf7;color:#2c3f86}',
  '.dsh-pet-hermes-copy.is-done{opacity:1;color:#2f8a4e}',
  '.dsh-pet-hermes-copy.is-failed{opacity:1;color:#b5523b}',
  '.dsh-pet-hermes-copy:focus-visible{outline:calc(var(--f)*0.08) solid #6d86d8;outline-offset:0}',
  '.dsh-pet-hermes-copy svg{width:62%;height:62%;display:block}',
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
  readonly alert: HermesAlert;
  readonly stale: boolean;
  readonly count: number;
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
export function hermesCopyText(alert: Pick<HermesAlert, 'title' | 'message'>, count = 1): string {
  const body = markdownToCopy(alert.message);
  return body ? `${hermesTitle(alert.title, count)}\n${body}` : hermesTitle(alert.title, count);
}

/** 建立可更新的提醒内容，卸载后迟到的响应不写 DOM。 */
export function createHermesAlertPanel(options: {
  open: (url: string) => void;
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
  const ack = document.createElement('button');
  ack.type = 'button';
  ack.className = 'dsh-pet-hermes-btn';
  ack.textContent = '知道了';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'dsh-pet-hermes-copy';
  paintCopyIcon(copy, 'copy');
  const actions = document.createElement('div');
  actions.className = 'dsh-pet-hermes-actions';
  actions.append(open, ack);
  el.append(copy, title, message, status, actions);
  let view: HermesAlertView | null = null;
  let pending = false;
  let acknowledgedId: string | null = null;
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
  function paint(): void {
    if (!view || disposed) return;
    title.textContent = hermesTitle(view.alert.title, view.count);
    // 正文按 Markdown 安全渲染（用户 2026-12-11：别再露星号和 [文字](链接) 原文）；只在内容变了时重建，
    // 免得每次状态刷新都把用户正在点的链接节点换掉。
    if (renderedMessage !== view.alert.message) {
      renderedMessage = view.alert.message;
      renderMarkdownLite(message, renderedMessage, openLink);
    }
    // 用户 2026-11-06 要求：不再显示数据新鲜度提示，只留确认失败/等待同步。
    status.textContent = error || (acknowledgedId === view.alert.id ? '已确认，等待同步' : '');
    open.disabled = !safeHermesUrl(view.alert.url);
    ack.disabled = pending || acknowledgedId === view.alert.id;
    ack.textContent = pending ? '确认中…' : '知道了';
  }
  open.addEventListener(
    'click',
    () => {
      const url = safeHermesUrl(view?.alert.url);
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
      if (!view) return;
      const text = hermesCopyText(view.alert, view.count);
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
  ack.addEventListener(
    'click',
    () => {
      if (!view || pending || acknowledgedId === view.alert.id) return;
      const id = view.alert.id;
      // 用户 2026-11-08 要求：点「知道了」立即停掉这一条的语音，不等确认请求回来。
      stopAlertSpeech(id);
      pending = true;
      error = '';
      paint();
      void acknowledge(options.baseUrl ?? ROUTE_PATH, id).then((ok) => {
        if (disposed) return;
        pending = false;
        if (ok) acknowledgedId = id;
        if (view?.alert.id === id) error = ok ? '' : '确认失败，请重试';
        paint();
      });
    },
    { signal: controller.signal },
  );
  return {
    el,
    update(next: HermesAlertView): void {
      if (view?.alert.id !== next.alert.id) error = '';
      view = next;
      paint();
    },
    dispose(): void {
      disposed = true;
      if (copiedTimer) clearTimeout(copiedTimer);
      controller.abort();
      el.remove();
    },
  };
}
