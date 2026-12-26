/** 真实 React/Chromium 与原生脚本的 Hermes 按钮、首拉及输入区契约，不连接用户服务。 */
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { rolldown } from 'rolldown';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { safeHermesUrl } = require('../../runtime/electron-helper/hermes-url.js');
const nativeFile = (name) => readFileSync(new URL('../../runtime/electron-helper/' + name, import.meta.url), 'utf8');
const alert = {
  id: 'stored-id',
  title: '<img src=x onerror=evil()>',
  message: '请查看 Hermes 对话',
  url: 'hermes://open/session%2Fone',
};
const snapshot = (alerts = [alert], stale = false) => ({ petId: 'blue', alerts, stale });
const state = (value, counter = 1, lock) => ({
  counter,
  sections: { hermesAlerts: { counter, data: value } },
  pets: lock ? { blue: { lock: { counter, data: lock } } } : {},
});
let server, browser, url;
before(async () => {
  const bundle = await rolldown({
    input: fileURLToPath(new URL('./hermes-alerts.fixture.js', import.meta.url)),
    platform: 'browser',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  });
  const { output } = await bundle.generate({ format: 'iife' });
  await bundle.close();
  server = createServer((req, res) => {
    if (req.url === '/fixture.js') {
      res.setHeader('content-type', 'text/javascript');
      res.end(output[0].code);
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(
      '<!doctype html><html><head><style>.dsh-pet-bubble{position:relative;opacity:1}button:focus-visible{outline:2px solid blue}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>',
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function open(t, initial = snapshot(), lock) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let current = state(initial, 1, lock);
  let releaseState;
  const writes = [];
  let ack = (route) => route.fulfill({ json: { ok: true } });
  await page.route('**/dsh-pet-7340/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/config'))
      return route.fulfill({
        json: { main: { pets: [{ id: 'blue', name: 'Blue', display: 'web', font: { family: 'sans-serif' } }] } },
      });
    if (path.endsWith('/state')) {
      if (new URL(request.url()).search)
        await new Promise((resolve) => {
          releaseState = resolve;
        });
      return route.fulfill({ json: current }).catch(() => {});
    }
    if (path.endsWith('/voice/quiet')) return route.fulfill({ json: { ok: true, quiet: false } });
    writes.push({ path, body: request.postDataJSON() });
    if (path.endsWith('/hermes/ack')) return ack(route);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(url);
  await page.waitForFunction(() => !!window.slots);
  return {
    page,
    writes,
    setAck: (handler) => {
      ack = handler;
    },
    update: async (value) => {
      current = state(value, current.counter + 1);
      await page.waitForFunction(() => !!window.slots);
      // 已挂起的长轮询由测试明确完成，不依赖 sleep。
      assert.ok(releaseState, '长轮询应该已挂起');
      releaseState();
    },
  };
}

test('浏览器首拉快照立即显示，文本安全、按钮不拖宠物也不切 DSH 会话', async (t) => {
  const { page, writes } = await open(t);
  await page.getByRole('button', { name: '查看对话' }).click();
  assert.deepEqual(await page.evaluate(() => window.opened), [[alert.url, '_blank', 'noopener,noreferrer']]);
  assert.equal(await page.locator('section img').count(), 0);
  assert.equal(await page.getByRole('status').textContent(), '');
  await page.getByRole('button', { name: '知道了' }).focus();
  await page.keyboard.press('Enter');
  await page.getByText('已确认，等待同步').waitFor();
  assert.equal(await page.getByRole('button', { name: '知道了' }).isDisabled(), true);
  assert.equal(await page.getByText(alert.message).isVisible(), true, '成功也应等宿主快照删除');
  assert.deepEqual(writes, [{ path: '/dsh-pet-7340/hermes/ack', body: { id: alert.id } }]);
  assert.equal(await page.evaluate(() => window.wrongFocus), 0);
  assert.equal(await page.evaluate(() => window.petDrags), 0);
});

test('浏览器失败可重试，HTTP 与业务 ok 均必需，stale 保留旧项并允许本地确认', async (t) => {
  const app = await open(t);
  app.setAck((route) => route.fulfill({ status: 503, json: { ok: true } }));
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByText('确认失败，请重试').waitFor();
  app.setAck((route) => route.fulfill({ json: { ok: false } }));
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.waitForFunction(
    () =>
      document.querySelector('[role=status]').textContent === '确认失败，请重试' &&
      ![...document.querySelectorAll('button')].find((b) => b.textContent === '知道了').disabled,
  );
  await app.update(snapshot([alert], true));
  await app.page.getByText(alert.message).waitFor();
  // 用户 2026-11-06 要求去掉「可能已过时」提示（#13）：stale 时只保留提醒本身。
  assert.equal(await app.page.getByText('提醒数据可能已过时', { exact: false }).count(), 0);
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).isDisabled(), false);
  assert.equal(await app.page.getByText(alert.message).isVisible(), true);
  assert.equal(app.writes.length, 2);
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.waitForFunction(
    () =>
      document.querySelector('[role=status]').textContent.includes('确认失败，请重试') &&
      ![...document.querySelectorAll('button')].find((b) => b.textContent === '知道了').disabled,
  );
  assert.equal(await app.page.getByText(alert.message).isVisible(), true, 'stale 时写入失败也必须保留提醒');
  assert.deepEqual(app.writes, Array(3).fill({ path: '/dsh-pet-7340/hermes/ack', body: { id: alert.id } }));
});

test('stale 首拉的健康来源提醒仍可打开和本地确认，不发送 Hermes approval', async (t) => {
  const app = await open(t, snapshot([alert], true));
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).isDisabled(), false);
  await app.page.getByText(alert.message).waitFor();
  // 用户 2026-11-06 要求去掉「可能已过时」提示（#13）：stale 时只保留提醒本身。
  assert.equal(await app.page.getByText('提醒数据可能已过时', { exact: false }).count(), 0);
  await app.page.getByRole('button', { name: '查看对话' }).click();
  assert.deepEqual(await app.page.evaluate(() => window.opened), [[alert.url, '_blank', 'noopener,noreferrer']]);
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByText('已确认，等待同步', { exact: false }).waitFor();
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).isDisabled(), true);
  assert.equal(await app.page.getByText(alert.message).isVisible(), true, '本地确认成功也等宿主删除');
  assert.deepEqual(app.writes, [{ path: '/dsh-pet-7340/hermes/ack', body: { id: alert.id } }]);
  await app.update(snapshot([], true));
  await app.page.getByRole('button', { name: '知道了' }).waitFor({ state: 'detached' });
});

test('确认在途时重挂面板仍只发一条请求，成功后由宿主快照删除', async (t) => {
  const app = await open(t);
  let finishAck;
  app.setAck(
    (route) =>
      new Promise((resolve) => {
        finishAck = () => resolve(route.fulfill({ json: { ok: true } }));
      }),
  );
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByRole('button', { name: '确认中…' }).waitFor();
  await app.page.evaluate(() => window.slots.showTodo());
  await app.page.getByText('用户待办').waitFor();
  await app.page.evaluate(() => window.slots.hideTodo());
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByRole('button', { name: '确认中…' }).waitFor();
  assert.equal(app.writes.length, 1);
  finishAck();
  await app.page.getByText('已确认，等待同步').waitFor();
  await app.update(snapshot([]));
  await app.page.getByRole('button', { name: '知道了' }).waitFor({ state: 'detached' });
});

test('浏览器待办优先、锁定隐藏、底层说话保留、宿主移除驱动消失', async (t) => {
  const app = await open(t);
  await app.page.getByText(alert.message).waitFor();
  await app.page.evaluate(() => {
    window.slots.showWhisper('原有说话', {}, 60000);
    window.slots.showTodo();
  });
  await app.page.getByText('用户待办').waitFor();
  assert.equal(await app.page.getByText(alert.message).count(), 0);
  await app.page.evaluate(() => window.slots.hideTodo());
  await app.page.getByText(alert.message).waitFor();
  await app.page.evaluate(() => window.lockAlerts(true));
  await app.page.getByText('原有说话').waitFor();
  await app.page.evaluate(() => window.lockAlerts(false));
  await app.page.getByText(alert.message).waitFor();
  await app.update(snapshot([]));
  await app.page.getByText('原有说话').waitFor();
  assert.equal(await app.page.getByText(alert.message).count(), 0);
});

test('首拉占用锁和无 URL，不能先闪出可点提醒', async (t) => {
  const app = await open(t, snapshot(), { locked: true, expiresAt: Date.now() + 60000 });
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).count(), 0);
  const noUrl = await open(t, snapshot([{ ...alert, url: 'javascript:evil()' }]));
  await noUrl.page.getByText(alert.message).waitFor();
  assert.equal(await noUrl.page.getByRole('button', { name: '查看对话' }).isDisabled(), true);
});

async function native(t) {
  const app = await open(t, snapshot([]));
  await app.page.evaluate(() => {
    window.__dshPetDebug = {};
    window.CONFIG = { isWindowClampedToWorkArea: false };
    window.VIEW = { x: 0, y: 0, w: 1920, h: 1080 };
    window.WORK_AREAS = [{ x: 0, y: 0, width: 1920, height: 1040 }];
    window.sprites = [];
    window.STATE_URL = location.origin + '/native-state';
    window.STATE_WAIT_MS = 20000;
    window.BASE = location.origin + '/dsh-pet-7340';
    window.workTick = 0;
    window.toScreen = (value) => value;
    window.petBridge = {
      openHermesConversation: (url) => window.opened.push(url),
      focusDshHost: () => window.wrongFocus++,
      setInputBusy: (value) => {
        window.busy = value;
      },
      setInputRegions: (value) => {
        window.regions = value;
      },
      requestKeyboardFocus: () => {},
    };
  });
  await app.page.setViewportSize({ width: 880, height: 782 });
  await app.page.addStyleTag({ content: nativeFile('index.html').match(/<style>([\s\S]*?)<\/style>/)[1] });
  for (const file of ['sprite.js', 'sprite/window-fit.js', 'sprite/input.js', 'sprite/bubble.js', 'events.js'])
    await app.page.addScriptTag({ content: nativeFile(file) });
  await app.page.evaluate(() => {
    const sprite = Object.create(PetSprite.prototype);
    Object.assign(sprite, {
      pet: { id: 'blue' },
      frozen: false,
      bubble: document.createElement('div'),
      menuOpen: false,
      todoOpen: false,
      dragState: { active: false },
      menuItems: [],
      inputRegionElements: new Set(),
      workSessionId: 'wrong-dsh-session',
      size: 440,
      winH: 268,
      halfW: 220,
      halfH: 123.75,
      margin: { l: 220, r: 220, t: 294, b: 220 },
      pos: { x: 600, y: 400 },
      winOffset: { x: 220, y: 294 },
      hitRect: { x: 137.5, y: 55, w: 165, h: 196 },
      el: document.createElement('div'),
      reportWindow() {},
      markPoseDirty() {},
    });
    sprite.inputRegionResize = new ResizeObserver(() => sprite.syncInputRegions());
    sprite.el.className = 'pet-sprite';
    sprite.el.style.cssText =
      'left:220px;top:294px;width:440px;height:247.5px;--pet-size:440px;--dsh-pet-font-bubble:20px';
    sprite.bubble.className = 'pet-bubble';
    sprite.bubble.addEventListener('pointerdown', () => window.wrongFocus++);
    sprite.el.appendChild(sprite.bubble);
    document.body.appendChild(sprite.el);
    window.nativeSprite = sprite;
    sprites.push(sprite);
  });
  return app;
}

test('桌宠画布与窗口对齐，滤镜 SVG 不占一行', async (t) => {
  const page = await browser.newPage({ javaScriptEnabled: false });
  t.after(() => page.close());
  await page.setContent(nativeFile('index.html'));
  const { width, height } = page.viewportSize();
  assert.deepEqual(await page.locator('#root').boundingBox(), { x: 0, y: 0, width, height });
});

test('桌宠菜单悬停普通项收起整条子菜单，保留主菜单并能再次展开', async (t) => {
  const { page } = await open(t, snapshot([]));
  await page.evaluate(() => {
    const style = document.createElement('style');
    style.textContent = S.MENU_CSS;
    document.head.appendChild(style);
    S.mountContextMenu({
      tree: [{ label: '动作', children: [{ label: '待机', children: [{ label: '游泳' }] }] }, { label: '重载配置' }],
      x: 10,
      y: 10,
      onAction() {},
    });
  });
  const columns = page.locator('.dsh-pet-menu-column:visible');
  await page.getByText('动作', { exact: true }).hover();
  await page.getByText('待机', { exact: true }).hover();
  assert.equal(await columns.count(), 3);
  await page.getByText('重载配置', { exact: true }).hover();
  assert.equal(await columns.count(), 1);
  await page.getByText('动作', { exact: true }).hover();
  assert.equal(await columns.count(), 2);
});

test('桌宠工作和说话气泡内的连续长文本折行且不截断', async (t) => {
  const { page } = await native(t);
  const text = 'https://example.org/' + 'a'.repeat(80);
  for (const slot of ['work', 'whisper']) {
    const result = await page.evaluate(
      ({ slot, text }) => {
        const sprite = window.nativeSprite;
        sprite.workOn = slot === 'work';
        sprite.workText = text;
        sprite.whisperOn = slot === 'whisper';
        sprite.whisperView = [{ text }];
        sprite.renderBubble();
        const line = sprite.bubble.firstElementChild;
        return {
          text: line.textContent,
          wraps: line.clientHeight > parseFloat(getComputedStyle(line).lineHeight),
          fits: line.scrollWidth <= line.clientWidth,
        };
      },
      { slot, text },
    );
    assert.deepEqual(result, { text, wraps: true, fits: true }, slot);
  }
});

test('原生首拉、输入 busy/矩形和两按钮事件路径，pending 防重复，失败保留提醒', async (t) => {
  const app = await native(t);
  await app.page.route('**/native-state*', (route) => route.fulfill({ json: state(snapshot()) }));
  await app.page.evaluate(() => pollStateOnce());
  await app.page.getByText(alert.message).waitFor();
  assert.equal(await app.page.evaluate(() => window.busy), true);
  assert.equal(await app.page.evaluate(() => window.regions.rects.length), 1);
  await app.page.getByRole('button', { name: '查看对话' }).click();
  assert.deepEqual(await app.page.evaluate(() => window.opened), [alert.url]);
  let finishAck;
  app.setAck(
    (route) =>
      new Promise((resolve) => {
        finishAck = () => {
          resolve(route.fulfill({ json: { ok: false } }));
        };
      }),
  );
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByRole('button', { name: '确认中…' }).waitFor();
  await app.page.evaluate(() => document.querySelector('section button:last-child').click());
  assert.equal(app.writes.length, 1);
  finishAck();
  await app.page.getByText('确认失败，请重试').waitFor();
  assert.equal(await app.page.evaluate(() => window.wrongFocus), 0);
  await app.page.evaluate(() => {
    nativeSprite.frozen = true;
    nativeSprite.renderBubble();
  });
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).count(), 0);
  assert.equal(await app.page.evaluate(() => window.busy), false);
  await app.page.evaluate(() => {
    nativeSprite.frozen = false;
    nativeSprite.renderBubble();
  });
  await app.page.getByText(alert.message).waitFor();
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.equal(await app.page.getByText(alert.message).isVisible(), true);
  await app.page.evaluate(() =>
    applyHermesAlertsLeaf({ counter: 2, data: { ...nativeSprite.hermesAlerts, stale: true } }),
  );
  await app.page.getByText(alert.message).waitFor();
  // 用户 2026-11-06 要求去掉「可能已过时」提示（#13）：stale 时只保留提醒本身。
  assert.equal(await app.page.getByText('提醒数据可能已过时', { exact: false }).count(), 0);
  await app.page.evaluate(() => {
    nativeSprite.todoOpen = true;
    nativeSprite.renderBubble();
  });
  assert.equal(await app.page.evaluate(() => nativeSprite.bubbleSlot), 'todo');
  await app.page.evaluate(() => {
    nativeSprite.todoOpen = false;
    nativeSprite.renderBubble();
  });
  await app.page.getByText(alert.message).waitFor();
  await app.page.evaluate(() =>
    applyHermesAlertsLeaf({ counter: 3, data: { petId: 'blue', alerts: [], stale: false } }),
  );
  assert.equal(await app.page.getByRole('button', { name: '知道了' }).count(), 0);
  assert.equal(await app.page.evaluate(() => window.busy), false);
});

test('原生提醒插队和撤回停掉旧音频，离队后同一 id 再来会重新朗读', async (t) => {
  const { page } = await native(t);
  await page.route('**/voice/speak', (route) => route.fulfill({ contentType: 'audio/mpeg', body: 'fixture' }));
  await page.evaluate(() => {
    S.setSurface('desktop');
    S.setVoiceConfig('', true);
    window.audioLog = [];
    window.Audio = class {
      async play() {
        window.audioLog.push('play');
      }
      pause() {
        window.audioLog.push('pause');
      }
    };
  });
  const show = (counter, ...ids) =>
    page.evaluate(({ counter, value }) => applyHermesAlertsLeaf({ counter, data: value }), {
      counter,
      value: snapshot(ids.map((id) => ({ ...alert, id }))),
    });
  await show(1, 'a');
  await page.waitForFunction(() => window.audioLog.length === 1);
  await show(2, 'b', 'a');
  await page.waitForFunction(() => window.audioLog.length >= 3);
  await show(3, 'a');
  assert.deepEqual(await page.evaluate(() => window.audioLog), ['play', 'pause', 'play', 'pause']);
  await show(4);
  await show(5, 'a');
  await page.waitForFunction(() => window.audioLog.length === 5);
  await show(6);
  assert.deepEqual(await page.evaluate(() => window.audioLog), ['play', 'pause', 'play', 'pause', 'play', 'pause']);
});

test('原生长语音在实际播完前保持气泡，播完再留尾巴', async (t) => {
  const { page } = await native(t);
  const delays = await page.evaluate(() => {
    let emit;
    S = {
      ...S,
      subscribeVoiceUtterance: (fn) => {
        emit = fn;
      },
      fetchState: () => new Promise(() => {}),
    };
    window.loopsStarted = false;
    startLoops();
    nativeSprite.whisperText = '测试语音';
    nativeSprite.whisperHold = S.BUBBLE_HOLD_IDLE;
    nativeSprite.applyWhisperHold({ kind: 'show', durationMs: 10000 });
    emit({ kind: 'start', seq: 1, text: '测试语音' });
    const during = nativeSprite.whisperHold.delayMs;
    emit({ kind: 'end', seq: 1, text: '测试语音' });
    return [during, nativeSprite.whisperHold.delayMs];
  });
  assert.deepEqual(delays, [50000, 1500]);
});

test('悬停后剪映开启及关闭，点击均遵守最新静音状态', async (t) => {
  const { page } = await native(t);
  const plays = await page.evaluate(async () => {
    let quiet = false;
    let now = 100000;
    const played = [];
    window.config = { clickSoundEnabled: true };
    Date.now = () => now;
    S = { ...S, isQuietNow: async () => quiet };
    window.Audio = class {
      async play() {
        played.push(now);
      }
    };
    refreshClickQuiet();
    now += 20000;
    quiet = true;
    playClickSound();
    await Promise.resolve();
    now += 4000;
    quiet = false;
    playClickSound();
    await Promise.resolve();
    return played;
  });
  assert.deepEqual(plays, [124000]);
});

test('静音期间积压的提醒：恢复出声后逐条确认也不补念，之后新来的照念', async (t) => {
  const app = await native(t);
  const spoken = await app.page.evaluate(async (base) => {
    const spoken = [];
    let quiet = true;
    // 只换掉静音询问与朗读两处：朗读按真实口径，出声前也问一次
    S = {
      ...S,
      isQuietNow: async () => quiet,
      speakAlert: (_text, id) => void S.isQuietNow().then((q) => q || spoken.push(id)),
    };
    const show = async (counter, ...ids) => {
      const alerts = ids.map((id) => ({ ...base, id }));
      applyHermesAlertsLeaf({ counter, data: { petId: 'blue', alerts, stale: false } });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    await show(10, 'q1', 'q2', 'q3');
    quiet = false;
    await show(11, 'q2', 'q3');
    await show(12, 'q3');
    await show(13, 'new');
    return spoken;
  }, alert);
  assert.deepEqual(spoken, ['new']);
});

const three = ['一', '二', '三'].map((n, i) => ({
  ...alert,
  id: 'id-' + i,
  title: 'Claude ' + n,
  message: '正文' + n,
}));
const button = (app, name) => app.page.getByRole('button', { name, exact: true });
const labels = (app) =>
  app.page
    .locator('.dsh-pet-hermes-btn')
    .evaluateAll((list) => list.filter((b) => !b.hidden).map((b) => b.textContent));

test('多条提醒用上一条/下一条来回切，不发确认；最后一条是知道了，点了才把看过的都收掉', async (t) => {
  const app = await open(t, snapshot(three));
  await app.page.getByText('正文一').waitFor();
  assert.deepEqual(await labels(app), ['查看对话', '上一条', '下一条']);
  assert.equal(await button(app, '上一条').isDisabled(), true);
  await app.page.getByText('老大，Claude 一 (1/3)').waitFor();
  await button(app, '下一条').click();
  await app.page.getByText('正文二').waitFor();
  await button(app, '上一条').click();
  await app.page.getByText('正文一').waitFor();
  await button(app, '下一条').click();
  // 切去待办再回来，仍停在刚才那一条
  await app.page.evaluate(() => window.slots.showTodo());
  await app.page.getByText('用户待办').waitFor();
  await app.page.evaluate(() => window.slots.hideTodo());
  await app.page.getByText('正文二').waitFor();
  await button(app, '下一条').click();
  await app.page.getByText('正文三').waitFor();
  assert.deepEqual(await labels(app), ['查看对话', '上一条', '知道了']);
  assert.deepEqual(app.writes, [], '翻页不能写任何东西');
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-1', 'id-2'],
  );
  await app.update(snapshot([]));
  await button(app, '知道了').waitFor({ state: 'detached' });
});

test('只有一条时没有上一条；停在最后一条时来了新的，按钮变回下一条', async (t) => {
  const app = await open(t, snapshot(three.slice(0, 1)));
  await app.page.getByText('正文一').waitFor();
  assert.deepEqual(await labels(app), ['查看对话', '知道了']);
  await app.update(snapshot(three.slice(0, 2)));
  await button(app, '下一条').waitFor();
  assert.equal(await app.page.getByText('正文一').isVisible(), true);
  assert.deepEqual(app.writes, []);
});

test('批量确认中有一条失败：报错可重试，已确认的不再重发', async (t) => {
  const app = await open(t, snapshot(three));
  await button(app, '下一条').click();
  await button(app, '下一条').click();
  app.setAck((route) => route.fulfill({ json: { ok: route.request().postDataJSON().id !== 'id-1' } }));
  await button(app, '知道了').click();
  await app.page.getByText('确认失败，请重试').waitFor();
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-1', 'id-1', 'id-2'],
  );
});

test('永久确认剩余 100 条才提示，确认失败和等待同步优先', async (t) => {
  const local = { ...alert, title: '虎妞', historyRemaining: 101 };
  const app = await open(t, snapshot([local]));
  const status = app.page.getByRole('status');
  assert.equal(await status.textContent(), '');
  await app.update(snapshot([{ ...local, historyRemaining: 100 }]));
  await app.page.getByText('确认记录仅剩 100 条').waitFor();
  assert.deepEqual(app.writes, []);
  app.setAck((route) => route.fulfill({ json: { ok: false } }));
  await button(app, '知道了').click();
  await app.page.getByText('确认失败，请重试', { exact: true }).waitFor();
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步', { exact: true }).waitFor();
});

test('原生小气泡满额不另起提醒或重念，余量恢复后原条目可重试', async (t) => {
  const app = await native(t);
  await app.page.evaluate(
    (alert) => {
      window.spoken = [];
      S = { ...S, isQuietNow: async () => false, speakAlert: (text) => window.spoken.push(text) };
      WORK_AREAS = [{ x: 0, y: 0, width: 300, height: 260 }];
      nativeSprite.sendBounds(0, 0);
      window.setRemaining = (counter, historyRemaining) =>
        applyHermesAlertsLeaf({
          counter,
          data: { petId: 'blue', alerts: [{ ...alert, historyRemaining }], stale: false },
        });
      setRemaining(1, 1);
      setRemaining(2, 0);
    },
    { ...alert, title: '虎妞' },
  );
  const status = app.page.getByRole('status');
  assert.match(await status.textContent(), /确认记录已满.*暂不能确认.*备份.*扩容/);
  assert.deepEqual(app.writes, []);
  const layout = await app.page.evaluate(() => {
    const status = document.querySelector('[role=status]');
    const text = status.getBoundingClientRect();
    const buttons = document.querySelector('.dsh-pet-hermes-actions').getBoundingClientRect();
    const bounds = nativeSprite.visibleClampRect();
    return {
      fits:
        text.left >= bounds.x &&
        text.right <= bounds.x + bounds.w &&
        text.top >= bounds.y &&
        text.bottom <= buttons.top &&
        buttons.bottom <= bounds.y + bounds.h,
      readable: status.scrollWidth <= status.clientWidth && parseFloat(getComputedStyle(status).fontSize) >= 12,
      spoken,
    };
  });
  const speech = ['虎妞说：' + alert.message + '。'];
  assert.deepEqual(layout, { fits: true, readable: true, spoken: speech });
  app.setAck((route) => route.fulfill({ json: { ok: false, reason: 'hermes-history-full' } }));
  await button(app, '知道了').click();
  await app.page.getByText('未确认的提醒已保留').waitFor();
  assert.equal(await button(app, '知道了').isDisabled(), true);
  await app.page.evaluate(() => setRemaining(3, 101));
  assert.equal(await status.textContent(), '');
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    [alert.id, alert.id],
  );
  assert.deepEqual(await app.page.evaluate(() => spoken), speech);
});

test('额度恢复的快照先到，旧确认的满额响应不锁住重试', async (t) => {
  const local = { ...alert, title: '虎妞', historyRemaining: 0 };
  const app = await open(t, snapshot([local]));
  app.setAck(async (route) => {
    await app.update(snapshot([{ ...local, historyRemaining: 1 }]));
    await app.page.getByText('确认记录仅剩 1 条').waitFor();
    return route.fulfill({ json: { ok: false, reason: 'hermes-history-full' } });
  });
  const response = app.page.waitForResponse(/\/hermes\/ack$/);
  await button(app, '知道了').click();
  await response;
  await button(app, '知道了').waitFor();
  assert.match(await app.page.getByRole('status').textContent(), /确认记录仅剩 1 条/);
  assert.equal(await button(app, '知道了').isEnabled(), true);
});

test('历史已满仍能确认后面的提醒，先到的快照不会抹掉容量提示', async (t) => {
  const app = await open(t, snapshot(three.slice(0, 2)));
  await button(app, '下一条').click();
  app.setAck(async (route) => {
    if (route.request().postDataJSON().id === 'id-0') {
      return route.fulfill({ json: { ok: false, reason: 'hermes-history-full' } });
    }
    await app.update(snapshot(three.slice(0, 1)));
    await app.page.getByText('正文一').waitFor();
    return route.fulfill({ json: { ok: true } });
  });
  await button(app, '知道了').click();
  await app.page.getByText('确认记录已满，未确认的提醒已保留').waitFor();
  assert.equal(await button(app, '知道了').isDisabled(), true);
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-1'],
  );
  // 后续来了另一条可独立确认的提醒，不反复请求已知满额的条目。
  await app.update(snapshot([three[0], three[2]]));
  await button(app, '下一条').click();
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await button(app, '知道了').click();
  await button(app, '知道了').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-1', 'id-2'],
  );
});

test('HTTP 写入失败即使返回容量字样也要停下，不能跳过', async (t) => {
  const app = await open(t, snapshot(three.slice(0, 2)));
  await button(app, '下一条').click();
  app.setAck((route) => route.fulfill({ status: 500, json: { ok: false, reason: 'hermes-history-full' } }));
  await button(app, '知道了').click();
  await app.page.getByText('确认失败，请重试').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0'],
  );
});

test('旧确认响应迟到不能确认已离队再出现的同 id 提醒', async (t) => {
  const app = await open(t, snapshot([three[0]]));
  let finish;
  const started = new Promise((resolve) =>
    app.setAck(
      (route) =>
        new Promise((respond) => {
          finish = () => respond(route.fulfill({ json: { ok: true } }));
          resolve();
        }),
    ),
  );
  await button(app, '知道了').click();
  await started;
  await app.update(snapshot([three[1]]));
  await app.page.getByText('正文二').waitFor();
  await app.update(snapshot([three[0]]));
  await app.page.getByText('正文一').waitFor();
  finish();
  await button(app, '知道了').waitFor();
  assert.equal(await button(app, '知道了').isEnabled(), true);
  app.setAck((route) => route.fulfill({ json: { ok: true } }));
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-0'],
  );
});

test('确认过的提醒用同一 id 再次出现，仍然可以确认', async (t) => {
  const app = await open(t, snapshot(three.slice(0, 1)));
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  await app.update(snapshot(three.slice(1, 2)));
  await app.page.getByText('正文二').waitFor();
  await app.update(snapshot(three.slice(0, 2)));
  await app.page.getByText('正文一').waitFor();
  await button(app, '下一条').click();
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.deepEqual(
    app.writes.map((w) => w.body.id),
    ['id-0', 'id-0', 'id-1'],
  );
});

test('双击下一条只翻页，不会把刚翻到的最后一条收掉', async (t) => {
  const app = await open(t, snapshot(three.slice(0, 2)));
  await button(app, '下一条').dblclick();
  await app.page.getByText('正文二').waitFor();
  assert.equal(await button(app, '知道了').isDisabled(), false);
  assert.deepEqual(app.writes, []);
  await button(app, '知道了').click();
  await app.page.getByText('已确认，等待同步').waitFor();
  assert.equal(app.writes.length, 2);
});

test('原生翻页：每条只念一次，往回翻不重念，气泡重新摆放且命中区同步', async (t) => {
  const app = await native(t);
  await app.page.evaluate((alerts) => {
    window.spoken = [];
    S = { ...S, isQuietNow: async () => false, speakAlert: (_text, id) => window.spoken.push(id) };
    alerts[1].message = '很长的正文。'.repeat(40);
    applyHermesAlertsLeaf({ counter: 2, data: { petId: 'blue', alerts, stale: false } });
  }, three);
  await button(app, '下一条').click();
  const shown = await app.page.evaluate(() => {
    const rect = nativeSprite.bubble.getBoundingClientRect();
    const bounds = nativeSprite.visibleClampRect();
    return {
      title: window.__dshPetDebug.lastBubbleTitle,
      sameRegion: regions.rects[0].height === rect.height && regions.rects[0].y === rect.y,
      inside: rect.top >= bounds.y && rect.bottom <= bounds.y + bounds.h,
      oneRow: new Set([...document.querySelectorAll('.dsh-pet-hermes-btn')].map((b) => b.offsetTop)).size === 1,
    };
  });
  assert.deepEqual(shown, { title: 'Claude 二', sameRegion: true, inside: true, oneRow: true });
  await button(app, '上一条').click();
  await button(app, '下一条').click();
  await button(app, '下一条').click();
  assert.deepEqual(await app.page.evaluate(() => window.spoken), ['id-0', 'id-1', 'id-2']);
  assert.equal(await app.page.evaluate(() => window.wrongFocus), 0);
});

test('通知在四边、挂边、多屏和小屏内完整摆放，移动后命中区同步', async (t) => {
  const app = await native(t);
  await app.page.evaluate((alert) => {
    nativeSprite.hermesAlerts = { petId: 'blue', alerts: [alert], stale: false };
    nativeSprite.renderBubble();
  }, alert);
  for (const [x, y] of [
    [-200, -100],
    [1680, -100],
    [-200, 900],
    [1680, 900],
    [-200, 400],
    [1680, 400],
    [600, -100],
    [600, 900],
    [600, 400],
  ]) {
    const result = await app.page.evaluate(
      ([x, y]) => {
        nativeSprite.sendBounds(x, y);
        const rect = nativeSprite.bubble.getBoundingClientRect().toJSON();
        const bounds = nativeSprite.visibleClampRect();
        nativeSprite.syncInputRegions();
        return {
          rect,
          bounds,
          repeated: nativeSprite.bubble.getBoundingClientRect().toJSON(),
          region: regions.rects[0],
        };
      },
      [x, y],
    );
    const { rect, bounds } = result;
    assert.ok(rect.left >= bounds.x && rect.top >= bounds.y, `左上边界 ${x},${y}`);
    assert.ok(rect.right <= bounds.x + bounds.w && rect.bottom <= bounds.y + bounds.h, `右下边界 ${x},${y}`);
    assert.deepEqual(result.repeated, rect, '重复布局不能振荡');
    assert.deepEqual(result.region, { x: rect.x, y: rect.y, width: rect.width, height: rect.height });
  }
  await app.page.evaluate(() => {
    nativeSprite.sendBounds(1680, -100);
    nativeSprite.el.style.setProperty('--dsh-pet-font-bubble', '36px');
  });
  await app.page.waitForFunction(() => {
    const rect = nativeSprite.bubble.getBoundingClientRect();
    const bounds = nativeSprite.visibleClampRect();
    return (
      rect.right <= bounds.x + bounds.w &&
      rect.bottom <= bounds.y + bounds.h &&
      regions.rects[0].width === rect.width &&
      regions.rects[0].height === rect.height
    );
  });
  await app.page.evaluate(() => {
    VIEW.x = -1920;
    VIEW.y = -200;
    WORK_AREAS = [
      { x: 0, y: 200, width: 1920, height: 1040 },
      { x: 1920, y: 0, width: 360, height: 300 },
    ];
    toScreen = (value) => value * 1.5;
    nativeSprite.hermesAlerts.alerts[0].title = 'DSH 长任务名称'.repeat(50);
    nativeSprite.hermesAlerts.alerts[0].message = '多行正文\n'.repeat(100);
    nativeSprite.sendBounds(1900, 0);
    nativeSprite.renderBubble();
  });
  await app.page.getByRole('button', { name: '知道了' }).scrollIntoViewIfNeeded();
  const small = await app.page.evaluate(() => {
    const rect = nativeSprite.bubble.getBoundingClientRect().toJSON();
    const panel = nativeSprite.hermesPanel.el;
    return {
      rect,
      bounds: nativeSprite.visibleClampRect(),
      scrollable: panel.scrollHeight > panel.clientHeight,
      region: regions.rects[0],
    };
  });
  assert.ok(small.scrollable, '过长内容仍可滚动访问按钮');
  assert.ok(small.rect.left >= small.bounds.x && small.rect.top >= small.bounds.y);
  assert.ok(
    small.rect.right <= small.bounds.x + small.bounds.w && small.rect.bottom <= small.bounds.y + small.bounds.h,
  );
  assert.equal(small.region.x, small.rect.x * 1.5, 'DPI 换算只发生在 IPC 边界');
  await app.page.getByRole('button', { name: '知道了' }).click();
  await app.page.getByText('已确认，等待同步').waitFor();
  await app.page.evaluate(() => {
    nativeSprite.hermesAlerts.alerts = [];
    nativeSprite.renderBubble();
  });
  assert.equal(await app.page.locator('.is-fitted-alert').count(), 0, '退出通知槽不影响其它气泡');
});

test('原生 IPC 白名单仅打开安全 Hermes/网页，不调用 DSH 或执行命令', () => {
  const handlers = new Map(),
    opened = [];
  const win = { isDestroyed: () => false };
  const stranger = {};
  const strangerWin = { isDestroyed: () => false };
  const copied = [];
  const sandbox = {
    require: (name) =>
      name === 'electron'
        ? {
            BrowserWindow: { fromWebContents: (sender) => (sender === stranger ? strangerWin : win) },
            clipboard: { writeText: (t) => copied.push(t) },
            screen: {},
          }
        : name === '../hermes-url.js'
          ? { safeHermesUrl }
          : { decideWindowIgnore() {} },
    module: { exports: {} },
    console,
    process: { env: {} },
    URL,
  };
  vm.runInNewContext(nativeFile('main/ipc.js'), sandbox);
  sandbox.module.exports.registerIpc({
    ipcMain: {
      on: (name, handler) => handlers.set(name, handler),
      handle: (name, handler) => handlers.set(name, handler),
    },
    petWindows: { state: { windows: new Map([['blue', win]]) } },
    shell: { openExternal: async (url) => opened.push(url) },
    openTarget: 'desktop',
  });
  for (const url of [
    'javascript:evil()',
    'file:///x',
    'https://name:pass@example.test',
    'hermes://open/a/b',
    alert.url,
    'https://example.test/#/session',
  ]) {
    handlers.get('pet:open-hermes')({ sender: {} }, { url });
  }
  assert.deepEqual(opened, [alert.url, 'https://example.test/#/session']);
  // 复制：只认宠物窗口、只收非空字符串、超长截断。
  const copy = handlers.get('pet:copy-text');
  assert.equal(copy({ sender: stranger }, 'x'), false);
  assert.equal(copy({ sender: {} }, { text: 'x' }), false);
  assert.equal(copy({ sender: {} }, ''), false);
  assert.equal(copy({ sender: {} }, '老大，测试\n正文'), true);
  assert.equal(copy({ sender: {} }, 'a'.repeat(30000)), true);
  assert.deepEqual(
    copied.map((t) => t.length),
    [8, 20000],
  );
});
