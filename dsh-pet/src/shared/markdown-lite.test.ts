/** 推送正文 Markdown：解析、去符号朗读、安全渲染（含截图真实样例与 XSS 用例）。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  markdownToCopy,
  markdownToPlain,
  markdownToSpeech,
  parseInline,
  parseMarkdownLite,
  renderMarkdownLite,
  safeMarkdownHref,
} from './markdown-lite.ts';

/** 用户 2026-12-11 截图里虎妞转来的原文（邮件链接换成同形状的假地址）。 */
const HUNIU_SAMPLE = [
  '老大，**Absolute Power Electric** 回邮件了：',
  '- 报价 **$750 + permit 费用**',
  '- 可以下周二上门',
  '[查看原邮件](https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJkabc)',
].join('\n');

/** 极简 DOM 替身：只实现渲染函数用到的接口，序列化时把文本转义，便于断言没有活的标签。 */
class FakeNode {
  readonly children: FakeNode[] = [];
  className = '';
  href = '';
  rel = '';
  title = '';
  readonly listeners = new Map<string, (event: { preventDefault(): void }) => void>();
  readonly tag: string;
  text: string;
  readonly ownerDocument: FakeDoc | null;
  constructor(tag: string, text = '', ownerDocument: FakeDoc | null = null) {
    this.tag = tag;
    this.text = text;
    this.ownerDocument = ownerDocument;
  }
  appendChild(child: FakeNode): FakeNode {
    if (child.tag === '#fragment') this.children.push(...child.children.splice(0));
    else this.children.push(child);
    return child;
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children.length = 0;
    for (const node of nodes) this.appendChild(node);
  }
  set textContent(value: string) {
    this.children.length = 0;
    this.children.push(new FakeNode('#text', value));
  }
  addEventListener(name: string, fn: (event: { preventDefault(): void }) => void): void {
    this.listeners.set(name, fn);
  }
  get html(): string {
    if (this.tag === '#text') return this.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const inner = this.children.map((c) => c.html).join('');
    const attrs = (this.className ? ` class="${this.className}"` : '') + (this.href ? ` href="${this.href}"` : '');
    return this.tag === 'div' ? inner : `<${this.tag}${attrs}>${inner}</${this.tag}>`;
  }
  /** 拼出可见文本（等于用户在气泡里看到的字）。 */
  get plain(): string {
    return this.tag === '#text' ? this.text : this.children.map((c) => c.plain).join('');
  }
  find(tag: string): FakeNode[] {
    return this.children.flatMap((c) => (c.tag === tag ? [c, ...c.find(tag)] : c.find(tag)));
  }
}
class FakeDoc {
  createElement(tag: string): FakeNode {
    return new FakeNode(tag, '', this);
  }
  createTextNode(text: string): FakeNode {
    return new FakeNode('#text', text, this);
  }
  createDocumentFragment(): FakeNode {
    return new FakeNode('#fragment', '', this);
  }
}

function render(text: string): { root: FakeNode; opened: string[] } {
  const root = new FakeNode('div', '', new FakeDoc());
  const opened: string[] = [];
  renderMarkdownLite(root as unknown as HTMLElement, text, (href) => opened.push(href));
  return { root, opened };
}

test('截图样例：显示时不露星号与链接原文，粗体与链接变成元素', () => {
  const { root, opened } = render(HUNIU_SAMPLE);
  assert.equal(
    root.plain,
    '老大，Absolute Power Electric 回邮件了：\n• 报价 $750 + permit 费用\n• 可以下周二上门\n查看原邮件',
  );
  assert.deepEqual(
    root.find('strong').map((n) => n.plain),
    ['Absolute Power Electric', '$750 + permit 费用'],
  );
  const [link] = root.find('a');
  assert.equal(link!.plain, '查看原邮件');
  assert.equal(link!.href, 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJkabc');
  let prevented = false;
  link!.listeners.get('click')!({ preventDefault: () => (prevented = true) });
  assert.equal(prevented, true, '气泡窗口自身不能跳转');
  assert.deepEqual(opened, ['https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJkabc']);
});

test('截图样例：朗读不念符号、不念网址', () => {
  const said = markdownToSpeech(HUNIU_SAMPLE);
  assert.equal(said, '老大，Absolute Power Electric 回邮件了：报价 $750 + permit 费用。可以下周二上门。查看原邮件。');
  assert.doesNotMatch(said, /[*[\]()#`]|https?:/);
});

test('朗读：裸网址念成「链接」，标题、引用、代码块与分隔线不念符号', () => {
  assert.equal(markdownToSpeech('详情见 https://example.com/a?b=1 。'), '详情见 链接 。');
  assert.equal(
    markdownToSpeech('# 日报\n> 引用 *斜体* 与 `code`\n---\n```\nrm -rf /\n```\n1. 第一'),
    '日报。引用 斜体 与 code。第一。',
  );
  assert.equal(markdownToSpeech('***'), '');
});

test('纯文本：链接只留文字，裸网址保留', () => {
  assert.equal(
    markdownToPlain('**完成** 见 [PR](https://github.com/x/y/pull/1)，日志 https://a.b/c。'),
    '完成 见 PR，日志 https://a.b/c。',
  );
});

test('行内语法：斜体、代码、转义、snake_case 与未闭合符号', () => {
  assert.deepEqual(parseInline('*斜* 和 _斜_'), [
    { kind: 'em', children: [{ kind: 'text', text: '斜' }] },
    { kind: 'text', text: ' 和 ' },
    { kind: 'em', children: [{ kind: 'text', text: '斜' }] },
  ]);
  assert.deepEqual(parseInline('`a**b**`'), [{ kind: 'code', text: 'a**b**' }]);
  assert.deepEqual(parseInline('\\*不是斜体\\*'), [{ kind: 'text', text: '*不是斜体*' }]);
  assert.deepEqual(parseInline('my_var_name'), [{ kind: 'text', text: 'my_var_name' }]);
  assert.deepEqual(parseInline('5 * 3 = 15, 2 ** 3'), [{ kind: 'text', text: '5 * 3 = 15, 2 ** 3' }]);
  assert.deepEqual(parseInline('**未闭合'), [{ kind: 'text', text: '**未闭合' }]);
});

test('裸网址：结尾标点和不配对的右括号不算网址', () => {
  const nodes = parseInline('看（https://example.com/a_(b)）。');
  const link = nodes.find((n) => n.kind === 'link');
  assert.equal(link?.kind === 'link' && link.href, 'https://example.com/a_(b)');
});

test('块级：列表、任务列表、有序列表、空行压缩', () => {
  const lines = parseMarkdownLite('\n\n- a\n  * b\n- [x] c\n2) d\n\n\n尾\n\n');
  assert.deepEqual(
    lines.map((l) => [l.kind, l.marker]),
    [
      ['item', '• '],
      ['item', '  • '],
      ['item', '☑ '],
      ['item', '2. '],
      ['blank', ''],
      ['para', ''],
    ],
  );
});

test('XSS：HTML 标签只当文字，不产生任何元素', () => {
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script> **<b>粗</b>**';
  const { root } = render(evil);
  assert.equal(root.plain, '<img src=x onerror=alert(1)><script>alert(2)</script> <b>粗</b>');
  assert.deepEqual(
    root.find('strong').map((n) => n.children.map((c) => c.tag)),
    [['#text']],
  );
  assert.deepEqual(root.find('img'), []);
  assert.deepEqual(root.find('script'), []);
  assert.doesNotMatch(root.html, /<(img|script|b)\b/);
});

test('XSS：危险协议和带凭据的链接降级成纯文字', () => {
  for (const href of [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'vbscript:x',
    'file:///C:/Windows/win.ini',
    'hermes://open/abc',
    'dsh://open',
    'https://user:pass@evil.example/',
  ]) {
    const { root } = render(`[点我](${href})`);
    assert.deepEqual(root.find('a'), [], href);
    assert.equal(root.plain, '点我', href);
    assert.equal(safeMarkdownHref(href), null, href);
  }
  // 形状不合法的危险链接保持原文，但同样不产生任何元素。
  const raw = render('[点我](data:text/html,<script>alert(1)</script>)').root;
  assert.deepEqual(raw.find('a'), []);
  assert.deepEqual(raw.find('script'), []);
  // 链接文字里的标签同样只是文字。
  const { root } = render('[<svg onload=alert(1)>](https://example.com)');
  assert.equal(root.find('a')[0]!.plain, '<svg onload=alert(1)>');
  assert.deepEqual(root.find('svg'), []);
});

test('深层嵌套不会递归爆栈', () => {
  const deep = '**'.repeat(200) + 'x' + '**'.repeat(200);
  assert.doesNotThrow(() => markdownToSpeech(deep));
  assert.doesNotThrow(() => render(deep));
});

test('源码约束：渲染不写 innerHTML / outerHTML / insertAdjacentHTML', () => {
  const src = readFileSync(new URL('./markdown-lite.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src.replace(/\/\*\*[\s\S]*?\*\//g, ''), /innerHTML|outerHTML|insertAdjacentHTML/);
});

test('所有推送入口共用同一份函数：面板渲染、桌面朗读、系统通知', () => {
  const panel = readFileSync(new URL('./hermes-alert-panel.ts', import.meta.url), 'utf8');
  assert.match(panel, /renderMarkdownLite\(message, /);
  assert.doesNotMatch(panel, /message\.textContent = /);
  const bubble = readFileSync(new URL('../../runtime/electron-helper/sprite/bubble.js', import.meta.url), 'utf8');
  assert.match(bubble, /S\.speakAlert\([^;]*S\.markdownToSpeech\(alert\.message\)/);
  const notify = readFileSync(new URL('./notify.ts', import.meta.url), 'utf8');
  assert.match(notify, /truncate\(markdownToPlain\(text\)\)/);
});

test('复制文本去掉 Markdown 符号，具名链接保留网址', () => {
  assert.equal(
    markdownToCopy(
      '**Absolute Power** 已发货\n- [查看原邮件](https://mail.example.com/x)\n裸链 https://a.example.com/b',
    ),
    'Absolute Power 已发货\n• 查看原邮件（https://mail.example.com/x）\n裸链 https://a.example.com/b',
  );
  assert.equal(markdownToCopy('[javascript:alert(1)](javascript:alert(1))'), 'javascript:alert(1)');
  assert.match(markdownToCopy('[https://a.example.com](https://a.example.com)'), /^https:\/\/a\.example\.com\/?$/);
});
