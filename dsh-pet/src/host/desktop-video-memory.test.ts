/** 运行桌面播放和运动脚本，用虚拟时钟控制视频换源、交叉淡化和迟到的媒体事件。 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { clampPointToRegion } from '../shared/displays.ts';

class Video extends EventTarget {
  src?: string;
  currentSrc = '';
  currentTime = 0;
  duration = 10;
  readyState = 0;
  paused = true;
  autoplay = false;
  plays = 0;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  classList = { add() {}, remove() {} };
  style = {};
  hasAttribute(name: string) {
    return name === 'src' && this.src !== undefined;
  }
  removeAttribute(name: string) {
    if (name === 'src') delete this.src;
  }
  load() {
    this.currentSrc = this.src ?? '';
    this.currentTime = 0;
    this.readyState = 0;
  }
  pause() {
    this.paused = true;
  }
  async play() {
    this.plays++;
    this.paused = false;
  }
  ready() {
    this.readyState = 2;
    this.dispatchEvent(new Event('loadeddata'));
  }
}

function fixture(t: TestContext, ipcRenderer?: EventEmitter) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const ctx = vm.createContext({
    navigator: { platform: 'Win32' },
    BASE: '',
    VIEW: { w: 1000, h: 1000 },
    AREAS: [{ x: 0, y: 0, width: 1000, height: 1000 }],
    S: { clampPointToRegion, isNoMirrorAnimation: () => false, pick: () => 'idle' },
    Date,
    window: { setTimeout, clearTimeout },
    performance: { now: () => Date.now() },
    requestAnimationFrame: (fn: () => void) => setTimeout(fn, 16),
    cancelAnimationFrame: clearTimeout,
  });
  for (const file of ['sprite', 'sprite/init', 'sprite/motion', 'sprite/menu', 'sprite/playback']) {
    vm.runInContext(
      readFileSync(new URL('../../runtime/electron-helper/' + file + '.js', import.meta.url), 'utf8'),
      ctx,
    );
  }
  if (ipcRenderer) {
    const contextBridge = {
      exposeInMainWorld(key: string, value: unknown) {
        ctx.window[key] = value;
      },
    };
    vm.runInNewContext(readFileSync(new URL('../../runtime/electron-helper/preload.js', import.meta.url), 'utf8'), {
      require: () => ({ contextBridge, ipcRenderer }),
    });
  }
  const pet = vm.runInContext('Object.create(PetSprite.prototype)', ctx);
  const a = new Video();
  const b = new Video();
  const reports: string[][] = [];
  Object.assign(pet, {
    pet: { id: 'p', animations: { idle: ['idle'], moves: { actions: [] } } },
    assetBase: '',
    videoA: a,
    videoB: b,
    halfW: 0,
    halfH: 0,
    pos: { x: 100, y: 100 },
    sendBounds(x: number, y: number) {
      pet.pos = { x, y };
    },
    reportPlayback: (...args: string[]) => reports.push(args),
    ac: new AbortController(),
    inputRegionMutation: { disconnect() {} },
    inputRegionResize: { disconnect() {} },
    inputRegionElements: new Set(),
    el: { remove() {} },
    closeMenu() {},
    renderBubble() {},
  });
  pet.initPlayback(pet.pet);
  pet.initMotion();
  pet.initPanels();
  return { pet, a, b, reports, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('重建桌宠时只释放该实例的碰撞监听，不留旧窗口引用', (t) => {
  const ipc = new EventEmitter();
  const other = () => {};
  const channels = ['pet:flight-states', 'pet:hit'];
  for (const channel of channels) ipc.on(channel, other);
  const { pet } = fixture(t, ipc);
  pet.subscribeCollision();
  for (const channel of channels) assert.equal(ipc.listenerCount(channel), 2);
  pet.dispose();
  for (const channel of channels) assert.deepEqual(ipc.listeners(channel), [other]);
});

function assertReleased(video: Video) {
  assert.equal(video.paused, true);
  assert.equal(video.autoplay, false);
  assert.equal(video.onended, null);
  assert.equal(video.onerror, null);
  assert.equal(video.hasAttribute('src'), false);
  assert.equal(video.currentSrc, '', '移除 src 后还要重新 load 才会放开旧素材');
}

test('双视频交接保留淡出画面，淡出后只释放后台素材', (t) => {
  const { pet, a, b, tick } = fixture(t);
  pet.playOnce('first');
  b.ready();
  pet.playOnce('second');
  a.ready();
  tick(179); // index.html 中 opacity 过渡为 180ms
  assert.equal(b.hasAttribute('src'), true);
  assert.equal(b.currentSrc, 'first.webm');
  assert.equal(b.paused, true);
  tick(171);
  assertReleased(b);
  assert.equal(a.currentSrc, 'second.webm');
  assert.equal(a.paused, false);
});

test('淡出期间复用同一节点，旧回收任务不清掉正在加载或播放的新片', (t) => {
  const { pet, a, b, tick } = fixture(t);
  pet.playOnce('first');
  b.ready();
  pet.playOnce('second');
  a.ready();
  tick(50);
  pet.playOnce('first');
  tick(350);
  assert.equal(b.currentSrc, 'first.webm');
  b.ready();
  tick(350);
  assert.equal(b.plays, 2);
  assert.equal(b.paused, false);
  assert.equal(b.currentSrc, 'first.webm');
  assertReleased(a);
});

const walk = { startRatio: 0.1, startYRatio: 0.1, targetRatio: 0.9, leadSec: 1, tailSec: 1 };

test('按名点播打断漫游，旧视频归零后不再驱动宠物跳回起点', (t) => {
  const { pet, a, b, tick } = fixture(t);
  pet.pendingMove = walk;
  pet.playOnce('walk');
  b.ready();
  b.currentTime = 5;
  tick(16);
  assert.equal(pet.pos.x, 500);
  pet.onMenuAction({ anim: 'next', playbackId: 'point' });
  a.ready();
  tick(350);
  tick(16);
  assert.equal(pet.pos.x, 500);
  assert.equal(pet.moveRef, null);
  assertReleased(b);
});

for (const outcome of ['被替换', '加载失败']) {
  test('漫游动画在开始前' + outcome + '，下一段动画不继承位移', (t) => {
    const { pet, b, tick } = fixture(t);
    pet.pendingMove = walk;
    pet.playOnce('walk');
    if (outcome === '加载失败') b.onerror!();
    pet.onMenuAction({ anim: 'next' });
    b.ready();
    b.currentTime = 5;
    tick(16);
    assert.equal(pet.pos.x, 100);
    assert.equal(pet.moveRef, null);
  });
}

test('独立位置指令不依赖视频时间，换片期间照常到达终点', (t) => {
  const { pet, a, b, tick } = fixture(t);
  pet.playOnce('first');
  b.ready();
  pet.moveToCenter(0.9, 0.1, 'line', 500);
  tick(100);
  assert.equal(pet.pos.x, 260);
  pet.onMenuAction({ anim: 'next', playbackId: 'point' });
  a.ready();
  tick(400);
  assert.equal(pet.pos.x, 900);
  assert.equal(pet.posFollow, null);
});

for (const reason of ['decode-error', 'asset-load']) {
  test('后台加载失败后解绑并释放视频，迟到事件不打断前台 ' + reason, async (t) => {
    const { pet, a, b, tick, reports } = fixture(t);
    pet.playOnce('first', 'visible');
    b.ready();
    await Promise.resolve();
    pet.playOnce('second', 'pending');
    a.paused = false; // 模拟自动播放抢先启动
    if (reason === 'decode-error') a.onerror!();
    else tick(10_000);
    assert.equal(pet.pending, null);
    assertReleased(a);
    a.ready();
    a.onended?.();
    assert.equal(a.plays, 0);
    assert.equal(b.paused, false);
    assert.equal(b.currentSrc, 'first.webm');
    assert.deepEqual(reports, [
      ['visible', 'playing'],
      ['pending', 'failed', reason],
    ]);
  });
}

test('销毁时清掉占用锁与待加载任务，迟到事件和到期回调不能重开视频', async (t) => {
  const { pet, a, b, tick, reports } = fixture(t);
  pet.playOnce('first');
  b.ready();
  pet.setLock({ locked: true, expiresAt: Date.now() + 5_000 });
  pet.playOnce('next', 'pending');
  assert.ok(pet.pending && pet.lockTimer);
  pet.dispose();
  const unlock = t.mock.method(pet, 'applyFreeze');
  assert.equal(pet.pending, null);
  assertReleased(a);
  assertReleased(b);
  a.ready();
  tick(10_001);
  await Promise.resolve();
  assert.equal(unlock.mock.callCount(), 0);
  assert.equal(a.plays, 0);
  assert.equal(pet.pending, null);
  assert.deepEqual(reports, [['pending', 'cancelled', 'superseded']]);
  assertReleased(a);
  assertReleased(b);
});

test('淡出途中销毁，前台 play 的迟到兑现不再上报 playing', async (t) => {
  const { pet, a, b, tick, reports } = fixture(t);
  pet.playOnce('first');
  b.ready();
  pet.playOnce('second', 'visible');
  a.ready();
  pet.dispose();
  assertReleased(a);
  assertReleased(b);
  await Promise.resolve();
  tick(350);
  assert.deepEqual(reports, [['visible', 'cancelled', 'superseded']]);
});
