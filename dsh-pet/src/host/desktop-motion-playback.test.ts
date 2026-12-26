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
        pause() {},
        load() {
          loads++;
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
