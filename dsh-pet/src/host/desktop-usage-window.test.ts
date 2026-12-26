/** 用量和报警面板共用的窗口生命周期。只用替身和虚拟时钟，不开 Electron。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';

const { createUsageWindow } = createRequire(import.meta.url)('../../runtime/electron-helper/main/usage-window.js');
const idle = 120_000;

function fixture(t: TestContext, page = 'usage.html') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const windows: Win[] = [];
  const loads: string[] = [];
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  let scale = 1;
  class Win extends EventEmitter {
    visible = false;
    destroyed = false;
    width: number;
    calls: string[] = [];
    webContents = Object.assign(new EventEmitter(), {
      setZoomFactor() {},
      setWindowOpenHandler() {},
      focus() {},
      executeJavaScript: async (script: string) => this.calls.push(script),
    });
    constructor(opts: { width: number }) {
      super();
      this.width = opts.width;
      windows.push(this);
    }
    async loadFile(file: string) {
      loads.push(file);
    }
    setAlwaysOnTop() {}
    setBounds() {}
    getBounds() {
      return { x: 0, y: 0, width: this.width, height: 440 };
    }
    focus() {}
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    show() {
      this.visible = true;
    }
    hide() {
      this.visible = false;
    }
    destroy() {
      assert.equal(this.destroyed, false);
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }
  const panel = createUsageWindow({
    BrowserWindow: Win,
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => display,
      getDisplayMatching: () => display,
    },
    helperDir: '.',
    page,
    zoom: () => scale,
  });
  t.after(() => panel.destroy());
  return { panel, windows, loads, Win, changeDpi: () => (scale = 2) };
}

for (const page of ['usage.html', 'alerts.html']) {
  test(`${page} 只在连续隐藏两分钟后释放，快开不重复监听，重建不额外刷新`, (t) => {
    const { panel, windows, loads } = fixture(t, page);
    panel.toggle();
    const w = windows[0]!;
    t.mock.timers.tick(idle);
    assert.ok(w.visible);
    panel.hide();
    t.mock.timers.tick(idle - 1);
    assert.ok(!w.destroyed);
    panel.toggle();
    t.mock.timers.tick(idle);
    assert.ok(w.visible && !w.destroyed);
    assert.equal(w.listenerCount('blur'), 1);
    assert.equal(w.webContents.listenerCount('before-input-event'), 1);
    panel.toggle();
    t.mock.timers.tick(idle - 1);
    assert.ok(!w.destroyed);
    t.mock.timers.tick(1);
    assert.ok(w.destroyed);
    assert.deepEqual(loads, [page]);
    panel.toggle();
    assert.deepEqual(loads, [page, page]);
    assert.ok(windows[1]!.visible);
    assert.equal(w.calls.filter((s) => s.includes('__usageHidden')).length, 2);
    assert.equal(w.calls.filter((s) => s.includes('__usageShown')).length, 1);
    assert.ok(!windows[1]!.calls.some((s) => s.includes('__usageShown')));
  });
}

test('失焦防反弹和 Esc 收起仍生效，旧窗口的事件和计时不能影响新窗口', (t) => {
  const { panel, windows, changeDpi } = fixture(t);
  panel.toggle();
  const w = windows[0]!;
  w.emit('blur');
  panel.toggle();
  assert.ok(!w.visible);
  t.mock.timers.tick(300);
  panel.toggle();
  assert.ok(w.visible);
  const escape = () =>
    w.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
  escape();
  assert.ok(!w.visible);
  changeDpi();
  panel.toggle();
  const next = windows[1]!;
  assert.ok(w.destroyed && next.visible);
  escape();
  w.emit('blur');
  w.emit('closed');
  assert.ok(next.visible);
  panel.toggle();
  assert.ok(!next.visible);
  t.mock.timers.tick(idle);
  assert.ok(next.destroyed);
  panel.toggle();
  panel.hide();
  panel.destroy();
  assert.ok(windows[2]!.destroyed);
  t.mock.timers.tick(idle);
  assert.equal(windows.length, 3);
});

test('加载失败或渲染进程退出后可以重试，关闭旧面板后迟到的加载失败不影响新面板', async (t) => {
  const { panel, windows, Win } = fixture(t);
  const error = t.mock.method(console, 'error', () => {});
  t.mock.method(
    Win.prototype,
    'loadFile',
    async () => {
      throw new Error('load failed');
    },
    { times: 2 },
  );
  panel.toggle();
  await Promise.resolve();
  assert.ok(windows[0]!.destroyed);
  panel.toggle();
  windows[1]!.destroy();
  panel.toggle();
  await Promise.resolve();
  assert.equal(error.mock.callCount(), 1);
  assert.ok(windows[2]!.visible);
  windows[2]!.webContents.emit('render-process-gone');
  assert.ok(windows[2]!.destroyed);
  panel.toggle();
  assert.ok(windows[3]!.visible);
});
