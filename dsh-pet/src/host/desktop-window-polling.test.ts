/** 用替身窗口与虚拟节拍验证桌面主进程。全程不启动 Electron、不连接实际 X11。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';

const require = createRequire(import.meta.url);
const { createWindows } = require('../../runtime/electron-helper/main/windows.js');
const { createRecall } = require('../../runtime/electron-helper/main/recall.js');
const { createDpi } = require('../../runtime/electron-helper/main/dpi.js');
const { shouldReassertTopmost, topmostLevel } = require('../../runtime/electron-helper/topmost-watchdog.js');

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timers = new Map<() => void, number>();
  t.mock.method(globalThis, 'setInterval', (cb: () => void, ms: number) => {
    timers.set(cb, ms);
    return cb;
  });
  t.mock.method(globalThis, 'clearInterval', (cb: () => void) => timers.delete(cb));
  const tick = (ms = 60, n = 1) => {
    for (let i = 0; i < n; i++) for (const [cb, interval] of timers) if (ms === interval) cb();
  };
  const prior = process.env.DSH_PET_PETS;
  process.env.DSH_PET_PETS = JSON.stringify([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_PET_PETS;
    else process.env.DSH_PET_PETS = prior;
  });
  const calls = { pointer: 0, visible: 0, taskbar: 0, bounds: 0, x11: 0 };
  const point = { x: 100, y: 90 };
  let n = 0;
  class Win extends EventEmitter {
    id = ++n;
    visible = false;
    destroyed = false;
    ignored = true;
    hidden = false;
    webContents = Object.assign(new EventEmitter(), {
      setBackgroundThrottling() {},
      setZoomFactor() {},
      isCrashed: () => false,
      isDestroyed: () => this.destroyed,
      send: (channel: string, hidden: boolean) => {
        if (channel === 'pet:window-hidden') this.hidden = hidden;
      },
    });
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents(ignore: boolean) {
      this.ignored = ignore;
    }
    setSkipTaskbar() {
      calls.taskbar++;
    }
    isVisible() {
      calls.visible++;
      return this.visible;
    }
    isDestroyed() {
      return this.destroyed;
    }
    getBounds() {
      calls.bounds++;
      return { x: (this.id - 1) * 300, y: 0, width: 200, height: 180 };
    }
    async loadFile() {}
    showInactive() {
      this.visible = true;
      this.emit('show');
    }
    hide() {
      this.visible = false;
      this.emit('hide');
    }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const screen = {
    getCursorScreenPoint: () => {
      calls.pointer++;
      return point;
    },
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ id: 1, scaleFactor: 2 }),
  };
  const linuxPointer = { get: (): typeof point | null => null };
  const dpi = createDpi({ screen, linuxPointer, forceDsf: '0' });
  const pets = createWindows({
    BrowserWindow: Win,
    screen,
    dpi,
    helperDir: '.',
    topmostLevel,
    shouldReassertTopmost,
    buildDeskGeometry: () => ({ hull: { x: 0, y: 0, width: 1920, height: 1080 } }),
    taskbarWatchdogEnabled: true,
  });
  const recall = createRecall({ petWindows: pets, topmostLevel: 'screen-saver', onChange: pets.syncInput });
  pets.create();
  const [a, b, c] = [...pets.state.windows.values()] as [Win, Win, Win];
  t.after(() => {
    pets.closeAll();
    pets.stopTaskbarWatchdog();
  });
  return { a, b, c, calls, tick, point, timers, pets, recall, linuxPointer };
}

test('三只宠物共用每拍一次光标采样，隐藏停表，关闭最后一窗停任务栏计时', (t) => {
  const { a, b, c, calls, tick, timers, pets, recall } = fixture(t);
  for (const win of [a, b, c]) win.emit('ready-to-show');
  t.mock.timers.tick(1);
  calls.visible = 0;
  tick(60, 1000);
  tick(1000, 60);
  assert.equal(calls.pointer, 1000);
  assert.equal(calls.bounds, 3000);
  assert.equal(calls.visible, 0);
  assert.equal(a.ignored, false);
  assert.equal(b.ignored, true);
  b.hide();
  c.hide();
  tick();
  assert.equal(calls.bounds, 3001);
  a.hide();
  assert.ok(a.hidden && b.hidden && c.hidden);
  tick(60, 1000);
  assert.equal(calls.pointer, 1001);
  assert.equal(calls.bounds, 3001);
  assert.ok(![...timers.values()].includes(60));
  recall.recall();
  assert.ok(!a.hidden && !b.hidden && !c.hidden);
  tick();
  assert.equal(calls.pointer, 1002);
  assert.equal(calls.bounds, 3004);
  const before = calls.taskbar;
  tick(3000);
  assert.equal(calls.taskbar - before, process.platform === 'win32' ? 3 : 0);
  pets.closeAll();
  assert.equal(timers.size, 0);
  pets.create();
  pets.state.windows.get('a').emit('ready-to-show');
  tick();
  assert.equal(calls.pointer, 1003);
});

test('窗口管理器未发送 show 时，首帧、兜底显示和主动召回都恢复轮询', (t) => {
  const { a, b, c, tick, calls, timers, recall } = fixture(t);
  for (const win of [a, b, c])
    win.showInactive = () => {
      win.visible = true;
    };
  a.emit('ready-to-show');
  b.webContents.emit('did-finish-load');
  t.mock.timers.tick(400);
  tick();
  assert.equal(calls.bounds, 2);
  recall.hide();
  tick();
  assert.equal(calls.bounds, 2);
  recall.show();
  tick();
  assert.equal(calls.bounds, 5);
  for (const win of [a, b, c]) win.destroy();
  assert.equal(timers.size, 0);
});

test('隐藏建窗等首帧或加载兜底，唤醒时同步漏掉显示事件的窗口，用户主动隐藏不被拉起', (t) => {
  const { a, b, c, calls, tick, pets } = fixture(t);
  tick();
  assert.equal(calls.pointer, 0);
  a.webContents.emit('did-finish-load');
  // 首次 showInactive 没有效果时，400ms 兜底仍然需要重试。
  t.mock.method(a, 'showInactive', () => {}, { times: 1 });
  a.emit('ready-to-show');
  assert.equal(a.visible, false);
  b.webContents.emit('did-finish-load');
  b.emit('ready-to-show');
  b.hide();
  t.mock.timers.tick(400);
  assert.equal(a.visible, true);
  assert.equal(b.visible, false);
  tick();
  assert.equal(a.ignored, false);
  assert.equal(calls.bounds, 1);
  a.hide();
  c.visible = true;
  const before = calls.taskbar;
  pets.resume();
  t.mock.timers.tick(1);
  assert.equal(calls.taskbar - before, 6);
  tick();
  assert.equal(calls.bounds, 2);
  assert.equal(a.visible, false);
});

test('共用采样仍独立处理余量超时、拖拽、菜单与 X11 缩放，冒烟暂停不读指针', (t) => {
  const { a, b, c, calls, tick, point, pets, linuxPointer } = fixture(t);
  for (const win of [a, b, c]) win.showInactive();
  pets.setPointerFallbackPaused(true);
  tick();
  assert.equal(calls.pointer, 0);
  assert.equal(calls.bounds, 0);
  pets.setPointerFallbackPaused(false);
  const { inputBusy, inputRegions } = pets.state;
  inputBusy.set(b.id, true);
  inputRegions.set(b.id, { dragging: true, rects: [] });
  tick();
  assert.equal(a.ignored, false);
  assert.equal(b.ignored, false);
  assert.equal(c.ignored, true);
  point.x = 10;
  tick(60, 6);
  assert.equal(a.ignored, false);
  tick();
  assert.equal(a.ignored, true);
  inputRegions.set(b.id, { dragging: false, rects: [{ x: 0, y: 80, width: 20, height: 20 }] });
  tick();
  assert.equal(b.ignored, true);
  point.x = 310;
  tick();
  assert.equal(b.ignored, false);
  linuxPointer.get = () => {
    calls.x11++;
    return { x: 1400, y: 180 };
  };
  tick();
  assert.equal(calls.x11, 1);
  assert.equal(c.ignored, false);
  assert.equal(b.ignored, true);
  b.destroy();
  assert.equal(inputRegions.has(b.id), false);
  assert.equal(inputBusy.has(b.id), false);
});
