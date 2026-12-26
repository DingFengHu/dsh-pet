/**
 * 逐屏尺寸适配：宠物落定在短边小于参考值（默认 2K 的 1440）的屏上时按比例缩小，回到大屏恢复。
 *
 * 线性化后 CSS 像素 = 物理像素 ÷ CONFIG.scale，所以换缩放只需三步：改 CONFIG.scale 并请主进程同步
 * 页面缩放、按新比例重新导入物理几何、让脚底中点停在原来的物理位置。拖拽/抛掷/走路/菜单等输入
 * 期间绝不切换（位置由输入或物理驱动），只在落位或交互结束后排一次检查。
 * PetSprite 由 sprite.js 定义，本文件只往原型上挂方法，必须在其后加载。
 * @module dsh-pet/runtime/electron-helper/sprite-screen-fit
 */
'use strict';

/** 缩放差小于此值视为相同，避免取整抖动反复切换。 */
const SCREEN_FIT_EPSILON = 0.01;

Object.assign(PetSprite.prototype, {
  /** 连续移动共用一次检查。菜单、提醒等可能长期打开，由 syncInputBusy 交还输入时再排。 */
  queueScreenFit() {
    if (this.screenFitTimer != null || this._inputBusy) return;
    this.screenFitTimer = window.setTimeout(() => {
      this.screenFitTimer = null;
      if (this.inputBusy()) return;
      if (!this.screenFitIdle()) this.queueScreenFit();
      else this.fitScreenScale();
    }, 500);
  },

  /** 此刻能否安全切换缩放：任何运动或输入进行中都不行。 */
  screenFitIdle() {
    return (
      !this.dragState.active &&
      this.throwRef === null &&
      this.moveRef === null &&
      this.posFollow === null &&
      this.pendingMove === null &&
      !this.inputBusy()
    );
  },

  /**
   * 按宠物中心所在的屏调整缩放；切换了返回 true。
   * 按中心选屏，按脚底锚定。若调整后中心会回到另一档缩放的屏，先保持当前比例。
   */
  fitScreenScale() {
    if (!(CONFIG.refScreenPx > 0) || !LAST_GEO || !this.pos) return false;
    if (!window.petBridge || typeof window.petBridge.setZoom !== 'function') return false;
    if (!this.screenFitIdle()) return false;
    const F = window.PetScreenFit;
    const panels = Array.isArray(LAST_GEO.panels) && LAST_GEO.panels.length > 0 ? LAST_GEO.panels : LAST_GEO.areas;
    // 脚底中点（物理像素）在换算前取：换完比例后它要原地不动
    const anchorX = toScreen(VIEW.x + this.pos.x + this.halfW);
    const anchorY = toScreen(VIEW.y + this.pos.y + this.winH);
    const scaleAt = (x, y) => F.targetScaleAt({ baseScale: CONFIG.baseScale, panels, refPx: CONFIG.refScreenPx, x, y });
    const target = scaleAt(anchorX, toScreen(VIEW.y + this.pos.y + this.halfH));
    if (!(target > 0) || Math.abs(target - CONFIG.scale) < SCREEN_FIT_EPSILON) return false;
    // 按 sendBounds 的取整规则预演新中心，避免上下骑缝时每 500ms 大小翻转。
    const projectedCenter = (anchor, origin, offset, half) =>
      origin + (Math.round((anchor - origin) / target - offset) + half) * target;
    const nextScale = scaleAt(
      projectedCenter(anchorX, LAST_GEO.hull.x, this.halfW, this.halfW),
      projectedCenter(anchorY, LAST_GEO.hull.y, this.winH, this.halfH),
    );
    if (nextScale > 0 && Math.abs(nextScale - target) >= SCREEN_FIT_EPSILON) return false;
    CONFIG.scale = target;
    window.petBridge.setZoom(target);
    if (!applyDeskGeometry(LAST_GEO)) return false;
    this.space = null; // 抛掷空间按新单位重建
    const x = toLocal(anchorX) - VIEW.x - this.halfW;
    const y = toLocal(anchorY) - VIEW.y - this.winH;
    // 位置写成会话内比例：页面缩放改变会触发 resize → position()，它按 customPos 还原
    this.customPos = { rx: (x + this.halfW) / VIEW.w, ry: (y + this.halfH) / VIEW.h };
    this.sendBounds(x, y);
    this.syncInputRegions();
    window.__dshPetDebug.screenFitScale = target;
    return true;
  },
});
