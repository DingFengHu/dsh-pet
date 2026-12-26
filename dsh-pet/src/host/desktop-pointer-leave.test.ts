/** 鼠标不动、鱼游走时没有 mousemove，分别验证主进程判定和实际的 preload/渲染端订阅。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { createWindowInput } = require('../../runtime/electron-helper/main/window-input.js');

test('鱼离开静止指针时只通知一次，交互期间不发，隐藏后不沿用旧命中', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const input = createWindowInput({ currentPointer: () => ({ x: 100, y: 90 }) });
  const sent: string[] = [];
  let x = 0;
  const win = {
    id: 1,
    isDestroyed: () => false,
    getBounds: () => ({ x, y: 0, width: 200, height: 180 }),
    setIgnoreMouseEvents() {},
    webContents: { isDestroyed: () => false, isCrashed: () => false, send: (name: string) => sent.push(name) },
  };
  const move = (left: number) => {
    x = left;
    t.mock.timers.tick(60);
  };
  input.show(win);
  move(200);
  move(0);
  move(90);
  move(200);
  assert.deepEqual(sent, ['pet:pointer-left']);
  move(0);
  move(200);
  assert.equal(sent.length, 2);
  move(0);
  input.state.inputBusy.set(win.id, true);
  move(200);
  input.state.inputBusy.set(win.id, false);
  move(200);
  move(0);
  input.hide(win);
  input.show(win);
  move(200);
  input.remove(win);
  assert.equal(sent.length, 2);
});

test('离窗、失焦、隐藏和主进程通知都复位悬停，保留拖选和拖拽租约，并按实例退订', () => {
  const ipcRenderer = new EventEmitter();
  const window = new EventTarget();
  const document = new EventTarget();
  const contextBridge = { exposeInMainWorld: (key: string, value: unknown) => Object.assign(window, { [key]: value }) };
  class Observer {
    observe() {}
  }
  const ctx = vm.createContext({
    window,
    document,
    AbortController,
    ResizeObserver: Observer,
    MutationObserver: Observer,
    PetSprite: class {},
    require: () => ({ contextBridge, ipcRenderer }),
  });
  for (const name of ['preload', 'sprite/init']) {
    vm.runInContext(
      readFileSync(new URL('../../runtime/electron-helper/' + name + '.js', import.meta.url), 'utf8'),
      ctx,
    );
  }
  const other = () => {};
  const channels = ['pet:pointer-left', 'pet:window-hidden'];
  for (const channel of channels) ipcRenderer.on(channel, other);
  let releases = 0;
  const pet = Object.assign(new ctx.PetSprite(), {
    hit: new EventTarget(),
    dragState: { active: false },
    closeMenu() {},
    setInteractive: () => releases++,
    setTip: (on: boolean) => (pet.tipOn = on),
  });
  pet.bindEvents();
  for (const leave of [
    () => document.dispatchEvent(new Event('mouseleave')),
    () => window.dispatchEvent(new Event('mouseleave')),
    () => window.dispatchEvent(new Event('blur')),
    () => ipcRenderer.emit('pet:pointer-left', {}),
    () => ipcRenderer.emit('pet:window-hidden', {}, true),
  ]) {
    pet.hoverBody = pet.tipOn = true;
    pet.tipCursor = { x: 10, y: 20 };
    ipcRenderer.emit('pet:window-hidden', {}, false);
    assert.equal(pet.tipOn, true);
    leave();
    assert.equal(pet.hoverBody, false);
    assert.equal(pet.tipOn, false);
    assert.equal(pet.tipCursor, null);
  }
  releases = 0;
  pet.textSelecting = true;
  document.dispatchEvent(new Event('mouseleave'));
  pet.textSelecting = false;
  pet.dragState.active = true;
  window.dispatchEvent(new Event('mouseleave'));
  assert.equal(releases, 0);
  pet.ac.abort();
  for (const channel of channels) assert.deepEqual(ipcRenderer.listeners(channel), [other]);
});
