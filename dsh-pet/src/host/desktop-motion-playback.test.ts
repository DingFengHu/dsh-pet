/** 真实桌面脚本，帧时钟和视频事件由测试逐步推进。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { clampPointToRegion } from '../shared/displays.ts';
import { springStep } from '../shared/physics/spring.ts';
import { PlaybackStore } from './playback/store.ts';

function loadSprite(scripts: string[], globals: Record<string, unknown>) {
  const ctx = vm.createContext({
    navigator: { platform: 'Win32' },
    CONFIG: { refScreenPx: 0 },
    BASE: '',
    window: { __dshPetDebug: {} },
    ...globals,
  });
  for (const file of ['sprite', ...scripts]) {
    vm.runInContext(
      readFileSync(new URL('../../runtime/electron-helper/' + file + '.js', import.meta.url), 'utf8'),
      ctx,
    );
  }
  return vm.runInContext('Object.create(PetSprite.prototype)', ctx);
}

test('弹簧位置指令在不同帧率下停稳，提交小数目标，释放位置跟随与逐帧上报', () => {
  for (const hz of [30, 60, 120, 144]) {
    for (const power of [0.1, 1, 5]) {
      let time = 0;
      const queue: Array<() => void> = [];
      const pet = loadSprite(['sprite/motion', 'sprite/screen-fit'], {
        S: { clampPointToRegion, springStep },
        VIEW: { w: 1920, h: 1080 },
        AREAS: [{ x: 0, y: 0, width: 1920, height: 1080 }],
        performance: { now: () => time },
        requestAnimationFrame: (fn: () => void) => queue.push(fn),
      });
      let sent = 0;
      Object.assign(pet, {
        halfW: 231,
        halfH: 129.9375,
        pos: { x: 50, y: 100 },
        physics: { throwPower: power },
        throwToken: 0,
        throwRef: null,
        moveToken: 0,
        moveRef: null,
        posFollowToken: 0,
        posFollow: null,
        dragState: { active: false },
        inputBusy: () => false,
        markPoseDirty() {},
        fitWindow() {
          return { ...pet.pos, offsetX: 0, offsetY: 0 };
        },
        reportWindow() {
          sent++;
        },
      });
      pet.moveToCenter(0.5001, 0.5, 'spring');
      for (let i = 0; i < hz * 10 && queue.length; i++) {
        time += 1000 / hz;
        queue.shift()!();
      }
      assert.equal(queue.length, 0, `未停稳，${hz}Hz，力度${power}`);
      assert.ok(sent > 0 && sent < hz * 10);
      assert.equal(pet.screenFitIdle(), true);
      assert.equal(pet.customPos.rx, 0.5001);
      assert.equal(pet.customPos.ry, 0.5);
      assert.equal(pet.pos.x, 729);
      assert.equal(pet.pos.y, 410);
    }
  }
});

test('按住不动时拖拽弹簧收敛停帧，再移动可唤醒，松手后旧回调无效', () => {
  for (const hz of [30, 60, 144]) {
    for (const power of [0.1, 1, 5]) {
      let time = 0;
      const queue: Array<() => void> = [];
      const pet = loadSprite(['sprite/motion'], {
        S: { springStep },
        performance: { now: () => time },
        requestAnimationFrame: (fn: () => void) => queue.push(fn),
        cancelAnimationFrame() {},
      });
      let sent = 0;
      Object.assign(pet, {
        pos: { x: 50, y: 100 },
        physics: { throwPower: power },
        dragFollow: null,
        dragFollowToken: 0,
        sendBounds(x: number, y: number) {
          pet.pos = { x: Math.round(x), y: Math.round(y) };
          sent++;
        },
      });
      for (const target of [
        { x: 729.2, y: 410.1 },
        { x: 320.7, y: 40.6 },
      ]) {
        pet.dragTarget = target;
        pet.startDragFollow();
        pet.startDragFollow();
        assert.equal(queue.length, 1);
        for (let i = 0; i < hz * 10 && queue.length; i++) {
          time += 1000 / hz;
          queue.shift()!();
        }
        assert.equal(queue.length, 0);
        assert.equal(pet.dragFollow, null);
        assert.deepEqual(pet.pos, { x: Math.round(target.x), y: Math.round(target.y) });
      }
      const previous = sent;
      pet.startDragFollow();
      pet.stopDragFollow();
      queue.shift()!();
      assert.equal(sent, previous);
    }
  }
});

test('拖到屏幕边缘不会持续追屏外坐标，反向移动不带上屏外速度', () => {
  let time = 0;
  const queue: Array<() => void> = [];
  const pet = loadSprite(['sprite/motion'], {
    S: { springStep },
    performance: { now: () => time },
    requestAnimationFrame: (fn: () => void) => queue.push(fn),
  });
  Object.assign(pet, {
    pos: { x: 1590, y: 70 },
    physics: { throwPower: 1 },
    dragTarget: { x: 1775, y: 70 },
    dragFollowToken: 0,
    dragFollow: null,
    sendBounds(x: number) {
      pet.pos.x = Math.min(1752, Math.round(x));
    },
  });
  function move(frames: number) {
    pet.startDragFollow();
    for (let i = 0; i < frames && queue.length; i++) {
      time += 1000 / 60;
      queue.shift()!();
    }
  }
  move(36);
  assert.equal(pet.pos.x, 1752);
  assert.equal(queue.length, 0);
  pet.dragTarget = { x: 1746, y: 70 };
  move(5);
  assert.ok(pet.pos.x < 1752);
});

test('屏幕适配只在落位后合并检查，输入期间停表，释放后等移动结束', () => {
  const timers: Array<() => void> = [];
  const pet = loadSprite(['sprite/input', 'sprite/screen-fit'], {
    CONFIG: { refScreenPx: 1440 },
    window: { __dshPetDebug: {}, setTimeout: (fn: () => void) => timers.push(fn) },
  });
  let fits = 0;
  Object.assign(pet, {
    dragState: { active: false },
    posFollow: null,
    throwRef: null,
    moveRef: null,
    pendingMove: null,
    fitScreenScale() {
      fits++;
    },
    syncInputRegions() {},
    markPoseDirty() {},
    reportWindow() {},
    fitWindow: () => ({ ...pet.pos, offsetX: 0, offsetY: 0 }),
  });
  for (let i = 0; i < 120; i++) pet.sendBounds(i, i);
  assert.equal(timers.length, 1);
  pet.menuOpen = true;
  pet.syncInputBusy();
  timers.shift()!();
  pet.sendBounds(40, 50);
  assert.equal(timers.length, 0);
  pet.moveRef = 1;
  pet.menuOpen = false;
  pet.syncInputBusy();
  timers.shift()!();
  assert.equal(fits, 0);
  pet.moveRef = null;
  timers.shift()!();
  assert.equal(fits, 1);
  assert.equal(timers.length, 0);
});

test('隐藏后暂停下一段自主动画，前台只恢复一次，不抢占新的点播', () => {
  const pet = loadSprite(['sprite/playback'], {
    S: { rollKind: () => 'idle', pick: () => 'idle' },
  });
  let plays = 0;
  Object.assign(pet, {
    pet: {},
    dragState: { active: false },
    animations: { idle: ['idle'] },
    gen: 0,
    windowHidden: true,
    stopMove() {},
    playOnce() {
      plays++;
    },
  });
  pet.playIdle();
  assert.equal(plays, 1, '启动仍要加载首段');
  pet.gen = 1;
  pet.playIdle();
  assert.equal(plays, 1);
  pet.windowHidden = false;
  pet.resumeIdle();
  pet.resumeIdle();
  assert.equal(plays, 2);
  pet.windowHidden = true;
  pet.playIdle();
  pet.pending = { anim: 'other', once: true };
  pet.switchTo('other', true, 'request');
  assert.equal(pet.pending.playbackId, 'request');
  pet.windowHidden = false;
  pet.resumeIdle();
  assert.equal(plays, 2);
});

test('隐藏期间新点播加载失败，显示发生在失败前后都只恢复一次', () => {
  for (const visibleFirst of [true, false]) {
    let resumed = 0;
    const pet = loadSprite(['sprite/playback'], {
      window: { setTimeout: () => 1, clearTimeout() {} },
      S: {},
    });
    Object.assign(pet, {
      pet: { id: 'a' },
      windowHidden: true,
      gen: 1,
      front: 0,
      idleDeferred: true,
      dragState: { active: false },
      videoB: Object.assign(new EventTarget(), {
        load() {},
        pause() {},
        hasAttribute: () => true,
        removeAttribute() {},
      }),
      playIdle() {
        resumed++;
      },
      reportPlayback() {},
    });
    pet.switchTo('next', true, 'request');
    if (visibleFirst) {
      pet.windowHidden = false;
      pet.resumeIdle();
    }
    assert.equal(resumed, 0);
    pet.videoB.onerror();
    assert.equal(resumed, visibleFirst ? 1 : 0);
    pet.windowHidden = false;
    pet.resumeIdle();
    assert.equal(resumed, 1);
  }
});

for (const outcome of ['ended', 'decode-error', 'play-rejected', 'asset-load']) {
  test('同名点播复用尚未解码的素材，最新编号收到真实结果 ' + outcome, async () => {
    const store = new PlaybackStore();
    let plays = 0;
    let loads = 0;
    let timeout = () => {};
    const video = () =>
      Object.assign(new EventTarget(), {
        readyState: 0,
        classList: { add() {}, remove() {} },
        style: {},
        hasAttribute() {
          return 'src' in this;
        },
        removeAttribute() {
          Reflect.deleteProperty(this, 'src');
        },
        pause() {},
        load() {
          if ('src' in this) loads++;
        },
        async play() {
          plays++;
          if (outcome === 'play-rejected') throw Error('rejected');
        },
      });
    const pet = loadSprite(['sprite/playback'], {
      S: {},
      window: {
        setTimeout(fn: () => void) {
          timeout = fn;
          return 1;
        },
        clearTimeout() {},
      },
    });
    Object.assign(pet, {
      pet: { id: 'a' },
      gen: 0,
      front: 0,
      assetBase: '',
      videoA: video(),
      videoB: video(),
      dragState: { active: true },
      reportPlayback: (id: string, status: string, reason?: string) => store.report(id, status, reason),
    });
    const first = store.create('a', 'idle');
    pet.playOnce('idle', first.playbackId);
    const second = store.create('a', 'idle');
    pet.playOnce('idle', second.playbackId);
    assert.equal(loads, 1);
    assert.equal(plays, 0);
    assert.equal(first.status, 'cancelled');
    assert.equal(second.status, 'accepted');
    if (outcome === 'decode-error') pet.videoB.onerror();
    if (outcome === 'asset-load') timeout();
    pet.videoB.dispatchEvent(new Event('loadeddata'));
    if (outcome === 'ended') assert.equal(second.status, 'accepted');
    await new Promise((r) => setImmediate(r));
    assert.equal(plays, outcome === 'decode-error' || outcome === 'asset-load' ? 0 : 1);
    if (outcome === 'ended') {
      assert.equal(second.status, 'playing');
      pet.videoB.onended();
      assert.equal(second.status, 'ended');
    } else {
      assert.equal(second.status, 'failed');
      assert.equal(second.reason, outcome);
    }
    assert.equal(first.status, 'cancelled');
    assert.equal(pet.pending, null);
  });
}
