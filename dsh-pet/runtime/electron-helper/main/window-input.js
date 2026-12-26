'use strict';
/**
 * 透明窗口输入：IPC 与指针兜底共用穿透镜像。所有可见窗口每拍只采样一次光标，
 * 命中区、拖拽租约和余量超时仍按窗口独立计算。
 * @module dsh-pet/runtime/electron-helper/main/window-input
 */
const { POINTER_POLL_MS, pointerZone, decideWindowIgnore } = require('../pointer-target.js');

function createWindowInput(dpi) {
  const visible = new Set();
  let pointerTimer = null;
  let paused = false;
  const winMargins = new Map(); // 气泡与系统钳制会让余量不对称，必须使用渲染端上报的值
  const windowIgnore = new Map();
  const inputBusy = new Map();
  const inputRegions = new Map(); // 菜单/聊天框局部矩形与拖拽标记
  const offBodyMs = new Map();
  const overBody = new Set(); // 上一拍光标落在身体上的窗口

  /** Electron 没有取值 API，所有翻转都经此出口，穿透期间保留 forward。 */
  function setWindowIgnore(win, ignore) {
    win.setIgnoreMouseEvents(ignore, { forward: true });
    windowIgnore.set(win.id, ignore);
  }

  function show(win) {
    visible.add(win);
    if (pointerTimer !== null) return;
    // Windows 的 forward 钩子可能静默失效，必须按原节拍独立查询。Linux 的 X11 查询由 dpi 处理。
    pointerTimer = setInterval(() => {
      if (paused) return;
      const point = dpi.currentPointer();
      for (const win of visible) {
        if (win.isDestroyed()) continue;
        const bounds = win.getBounds();
        if (bounds.width < 8 || bounds.height < 8) continue;
        const ignoring = windowIgnore.get(win.id) !== false;
        const busy = inputBusy.get(win.id) === true;
        const margin = winMargins.get(win.id);
        const zone = pointerZone(bounds, point, margin);
        // 鱼自己游走时没有 mousemove。只在刚离开身体的那一拍通知，拖拽和面板期间不补发。
        if (zone === 'body') overBody.add(win);
        else if (overBody.delete(win) && !busy && !win.webContents.isDestroyed() && !win.webContents.isCrashed()) {
          win.webContents.send('pet:pointer-left');
        }
        const inMargin = !busy && zone === 'margin';
        const nextMs = inMargin ? (offBodyMs.get(win.id) ?? 0) + POINTER_POLL_MS : 0;
        offBodyMs.set(win.id, nextMs);
        const next = decideWindowIgnore(bounds, point, ignoring, busy, nextMs, inputRegions.get(win.id), margin);
        if (next !== ignoring) setWindowIgnore(win, next);
      }
    }, POINTER_POLL_MS);
  }

  function hide(win) {
    visible.delete(win);
    overBody.delete(win);
    offBodyMs.delete(win.id);
    if (visible.size || pointerTimer === null) return;
    clearInterval(pointerTimer);
    pointerTimer = null;
  }

  function remove(win) {
    hide(win);
    winMargins.delete(win.id);
    windowIgnore.delete(win.id);
    inputBusy.delete(win.id);
    inputRegions.delete(win.id);
  }

  return {
    state: { winMargins, windowIgnore, inputBusy, inputRegions, offBodyMs },
    setWindowIgnore,
    show,
    hide,
    remove,
    get pointerFallbackPaused() {
      return paused;
    },
    setPointerFallbackPaused(value) {
      paused = value;
    },
  };
}

module.exports = { createWindowInput };
