/**
 * 推送正文的轻量 Markdown：气泡显示与语音朗读共用同一份解析。
 *
 * 虎妞、Claude、DSH 等推送的正文常带 Markdown（`**粗体**`、`[文字](链接)`），原样显示会露星号，
 * 朗读也会把符号念出来（用户 2026-12-11 截图）。这里只认最常用的一小撮语法：
 * 粗体、斜体、行内代码、链接、裸网址、标题、引用、列表、代码块围栏。
 *
 * 安全：渲染只用 createElement / textContent 建节点，从不拼 HTML，正文里的 `<script>`、
 * `<img onerror>` 之类一律是纯文本；链接只放行无凭据的 http(s)，`javascript:` 等降级成纯文字。
 * 点击链接不在气泡里跳转，交给调用方（桌面端走主进程 shell.openExternal，网页端 window.open）。
 * @module dsh-pet/src/shared/markdown-lite
 */
import { safeHermesUrl } from './hermes-alerts.ts';

/** 行内片段。 */
export type MdInline =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'strong' | 'em'; readonly children: readonly MdInline[] }
  | { readonly kind: 'code'; readonly text: string }
  /** href 为 null：链接地址不安全，只保留文字。 */
  | {
      readonly kind: 'link';
      readonly children: readonly MdInline[];
      readonly href: string | null;
      readonly bare: boolean;
    };

/** 一行正文。`marker` 是列表的显示前缀（`• ` / `1. `）。 */
export interface MdLine {
  readonly kind: 'para' | 'heading' | 'quote' | 'item' | 'code' | 'blank';
  readonly marker: string;
  readonly inline: readonly MdInline[];
}

/** 只放行无凭据的 http(s) 地址；其它协议（含 hermes://、dsh://）在正文里不当链接。 */
export function safeMarkdownHref(value: string): string | null {
  const href = safeHermesUrl(value.trim());
  return href && /^https?:\/\//i.test(href) ? href : null;
}

/**
 * 行内语法，按出现位置从左到右匹配：反斜杠转义、行内代码、链接、粗体、斜体、裸网址。
 * `_` 两侧不能是字母数字，免得把 snake_case 当斜体。
 */
const INLINE_RE = new RegExp(
  [
    /\\([\\`*_[\]()#>!+\-.~|])/u.source,
    /(`+)([^`]|[^`][^]*?[^`])\2(?!`)/u.source,
    /\[([^\]\n]+)\]\(\s*<?([^()\s<>]+(?:\([^()\s]*\)[^()\s<>]*)*)>?(?:\s+"[^"]*")?\s*\)/u.source,
    /\*\*(?=\S)([^]+?)(?<=\S)\*\*/u.source,
    /(?<![\p{L}\p{N}_])__(?=\S)([^]+?)(?<=\S)__(?![\p{L}\p{N}_])/u.source,
    /\*(?=[^\s*])([^]+?)(?<=[^\s*])\*(?!\*)/u.source,
    /(?<![\p{L}\p{N}_])_(?=[^\s_])([^]+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/u.source,
    /(https?:\/\/[^\s<>"'`，。；！？、（）《》「」『』【】]+)/u.source,
  ].join('|'),
  'gu',
);

/** 裸网址末尾的标点不算网址；右括号只在不配对时剥掉。 */
function trimBareUrl(url: string): string {
  let out = url.replace(/[.,;:!?。，；：！？、》」』"'*_~]+$/u, '');
  while (out.endsWith(')') && (out.match(/\(/g)?.length ?? 0) < (out.match(/\)/g)?.length ?? 0)) {
    out = out.slice(0, -1).replace(/[.,;:!?。，；：！？、]+$/u, '');
  }
  return out;
}

/** 合并相邻文本片段。 */
function pushText(out: MdInline[], text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last?.kind === 'text') out[out.length - 1] = { kind: 'text', text: last.text + text };
  else out.push({ kind: 'text', text });
}

/**
 * 解析一行里的行内语法。
 * @param text - 单行正文（不含换行）。
 * @param depth - 嵌套深度；超过 4 层按纯文本处理，防止恶意输入递归过深。
 */
export function parseInline(text: string, depth = 0): MdInline[] {
  const out: MdInline[] = [];
  if (depth > 4) {
    pushText(out, text);
    return out;
  }
  let at = 0;
  const matches = [...text.matchAll(INLINE_RE)];
  for (const m of matches) {
    const start = m.index;
    if (start < at) continue;
    pushText(out, text.slice(at, start));
    const [whole, escaped, , code, label, href, strong, strong2, em, em2, bare] = m;
    if (escaped !== undefined) pushText(out, escaped);
    else if (code !== undefined)
      out.push({ kind: 'code', text: code.trim() === '' ? code : code.replace(/^ (.*) $/, '$1') });
    else if (label !== undefined && href !== undefined)
      out.push({ kind: 'link', children: parseInline(label, depth + 1), href: safeMarkdownHref(href), bare: false });
    else if (strong !== undefined || strong2 !== undefined)
      out.push({ kind: 'strong', children: parseInline((strong ?? strong2)!, depth + 1) });
    else if (em !== undefined || em2 !== undefined)
      out.push({ kind: 'em', children: parseInline((em ?? em2)!, depth + 1) });
    else if (bare !== undefined) {
      const url = trimBareUrl(bare);
      const safe = safeMarkdownHref(url);
      if (safe) out.push({ kind: 'link', children: [{ kind: 'text', text: url }], href: safe, bare: true });
      else pushText(out, url);
      at = start + url.length;
      continue;
    } else pushText(out, whole);
    at = start + whole.length;
  }
  pushText(out, text.slice(at));
  return out;
}

/** 解析整段正文：逐行识别块级前缀，行内交给 parseInline。代码块围栏里的行原样保留。 */
export function parseMarkdownLite(text: string): MdLine[] {
  const lines: MdLine[] = [];
  let fenced = false;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (/^\s{0,3}(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      lines.push({ kind: 'code', marker: '', inline: [{ kind: 'code', text: raw }] });
      continue;
    }
    if (raw.trim() === '') {
      lines.push({ kind: 'blank', marker: '', inline: [] });
      continue;
    }
    // 分隔线（--- / *** / ___）不显示也不念。
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(raw)) continue;
    let m = /^\s{0,3}#{1,6}\s+(.*?)(\s+#+)?\s*$/.exec(raw);
    if (m) {
      lines.push({ kind: 'heading', marker: '', inline: parseInline(m[1]!) });
      continue;
    }
    m = /^\s{0,3}>\s?(.*)$/.exec(raw);
    if (m) {
      lines.push({ kind: 'quote', marker: '', inline: parseInline(m[1]!.replace(/^(\s*>\s?)+/, '')) });
      continue;
    }
    m = /^(\s*)[-*+]\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(raw);
    if (m) {
      const indent = '  '.repeat(Math.min(3, Math.floor(m[1]!.length / 2)));
      const box = m[2] === undefined ? '• ' : m[2] === ' ' ? '☐ ' : '☑ ';
      lines.push({ kind: 'item', marker: indent + box, inline: parseInline(m[3]!) });
      continue;
    }
    m = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(raw);
    if (m) {
      const indent = '  '.repeat(Math.min(3, Math.floor(m[1]!.length / 2)));
      lines.push({ kind: 'item', marker: `${indent}${m[2]}. `, inline: parseInline(m[3]!) });
      continue;
    }
    lines.push({ kind: 'para', marker: '', inline: parseInline(raw) });
  }
  // 头尾空行没有意义，连续空行压成一行。
  const out: MdLine[] = [];
  for (const line of lines) {
    if (line.kind === 'blank' && (out.length === 0 || out[out.length - 1]!.kind === 'blank')) continue;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1]!.kind === 'blank') out.pop();
  return out;
}

/** 链接与裸网址在纯文本里的写法。 */
type UrlMode = 'keep' | 'word' | 'drop' | 'copy';

function inlineToPlain(nodes: readonly MdInline[], urls: UrlMode): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text' || node.kind === 'code') out += node.text;
    else if (node.kind === 'link' && node.bare)
      out += urls === 'keep' || urls === 'copy' ? (node.href ?? '') : urls === 'word' ? '链接' : '';
    else if (node.kind === 'link' && urls === 'copy' && node.href) {
      const label = inlineToPlain(node.children, urls);
      const same = label === node.href || `${label}/` === node.href;
      out += label && !same ? `${label}（${node.href}）` : node.href;
    } else out += inlineToPlain(node.children, urls);
  }
  return out;
}

/**
 * 去掉 Markdown 符号的纯文本，给系统通知等不能渲染格式的地方用。
 * `[文字](链接)` 只留文字，裸网址保留，列表留「• 」前缀，行之间仍用换行。
 */
export function markdownToPlain(text: string): string {
  return parseMarkdownLite(text)
    .map((line) => (line.kind === 'blank' ? '' : line.marker + inlineToPlain(line.inline, 'keep')))
    .join('\n');
}

/**
 * 复制到剪贴板用的纯文本：和 markdownToPlain 一样去符号，但 `[文字](链接)` 写成「文字（链接）」，网址不丢。
 */
export function markdownToCopy(text: string): string {
  return parseMarkdownLite(text)
    .map((line) => (line.kind === 'blank' ? '' : line.marker + inlineToPlain(line.inline, 'copy')))
    .join('\n');
}

/**
 * 朗读用的纯文本：不念任何 Markdown 符号，`[文字](链接)` 只念文字，裸网址念成「链接」，
 * 列表前缀与代码块不念；每行末尾没有标点时补一个句号，免得几行连成一句。
 */
export function markdownToSpeech(text: string): string {
  const parts: string[] = [];
  for (const line of parseMarkdownLite(text)) {
    if (line.kind === 'blank' || line.kind === 'code') continue;
    const said = inlineToPlain(line.inline, 'word')
      .replace(/[*_`~#>|]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!said) continue;
    parts.push(/[。！？；，、：.!?;,:…]$/u.test(said) ? said : said + '。');
  }
  return parts.join('');
}

/**
 * 把正文渲染进容器：只建元素与文本节点，从不写 innerHTML。
 *
 * @param target - 目标容器，原内容会被替换；容器应保持 `white-space:pre-wrap`，行间用换行符分隔。
 * @param text - 推送原文。
 * @param open - 点击链接时调用，参数是已校验的 http(s) 地址；气泡自身不跳转。
 */
export function renderMarkdownLite(target: HTMLElement, text: string, open: (href: string) => void): void {
  const doc = target.ownerDocument;
  const build = (nodes: readonly MdInline[], parent: Node): void => {
    for (const node of nodes) {
      if (node.kind === 'text') parent.appendChild(doc.createTextNode(node.text));
      else if (node.kind === 'code') {
        const el = doc.createElement('code');
        el.className = 'dsh-pet-md-code';
        el.textContent = node.text;
        parent.appendChild(el);
      } else if (node.kind === 'strong' || node.kind === 'em') {
        const el = doc.createElement(node.kind);
        build(node.children, el);
        parent.appendChild(el);
      } else if (node.kind !== 'link' || node.href === null) {
        build(node.children, parent);
      } else {
        const href = node.href;
        const a = doc.createElement('a');
        a.className = 'dsh-pet-md-link';
        a.href = href;
        a.rel = 'noopener noreferrer';
        a.title = href;
        // 用户 2026-12-11 要能拖选复制：链接不当拖拽源，从链接上开始拖也是选字。
        a.draggable = false;
        build(node.children, a);
        // 气泡窗口本身绝不导航：拦下默认行为，交给调用方用系统浏览器打开。
        a.addEventListener('click', (event) => {
          event.preventDefault();
          // 拖选结束在链接上也会触发 click：有选中的文字就当在选字，不打开。
          if ((doc.getSelection?.()?.toString() ?? '') !== '') return;
          open(href);
        });
        a.addEventListener('auxclick', (event) => event.preventDefault());
        parent.appendChild(a);
      }
    }
  };
  const frag = doc.createDocumentFragment();
  parseMarkdownLite(text).forEach((line, index) => {
    if (index > 0) frag.appendChild(doc.createTextNode('\n'));
    if (line.kind === 'blank') return;
    if (line.kind === 'heading' || line.kind === 'quote') {
      const el = doc.createElement(line.kind === 'heading' ? 'strong' : 'span');
      el.className = `dsh-pet-md-${line.kind}`;
      build(line.inline, el);
      frag.appendChild(el);
      return;
    }
    if (line.marker) frag.appendChild(doc.createTextNode(line.marker));
    build(line.inline, frag);
  });
  target.replaceChildren(frag);
}

/** 正文里格式元素的样式；挂在提醒正文类下，不影响其它气泡。 */
export const MARKDOWN_LITE_CSS = [
  '.dsh-pet-hermes-msg strong{font-weight:700}',
  '.dsh-pet-hermes-msg em{font-style:italic}',
  '.dsh-pet-hermes-msg .dsh-pet-md-code{font-family:Consolas,"Cascadia Mono",monospace;font-size:.92em;',
  'background:#eef0f8;border-radius:.3em;padding:0 .25em}',
  '.dsh-pet-hermes-msg .dsh-pet-md-quote{color:#5b6796}',
  '.dsh-pet-hermes-msg .dsh-pet-md-link{color:#2f5bd3;text-decoration:underline;cursor:pointer;overflow-wrap:anywhere}',
  '.dsh-pet-hermes-msg .dsh-pet-md-link:hover{color:#1d3f9e}',
].join('');
