/** 用真实的桌面抛掷驱动和物理步进，逐帧观察落地挤压。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import * as S from '../shared/physics.ts';

const motion = readFileSync(new URL('../../runtime/electron-helper/sprite/motion.js', import.meta.url), 'utf8');
const area = { x: 0, y: 0, width: 1920, height: 1080 };
const single = S.throwSpace({ areas: [area], size: 320, sideAllow: 0 });
const floor = single.bounds[0].maxY;

function launch(x: number, y: number, vx: number, vy: number, space = single) {
  let time = 0;
  const queue: Array<() => void> = [];
  const depths: number[] = [];
  class PetSprite {
    declare startThrow: (x: number, y: number, vx: number, vy: number) => void;
  }
  vm.runInNewContext(motion, {
    S,
    PetSprite,
    window: { __dshPetDebug: {} },
    VIEW: { w: area.width, h: area.height },
    performance: { now: () => time },
    requestAnimationFrame: (fn: () => void) => queue.push(fn),
  });
  const pet = Object.assign(new PetSprite(), {
    physics: { ...S.DEFAULT_PHYSICS, petCollision: false },
    throwToken: 0,
    front: 1,
    videoB: {},
    pos: { x, y },
    stopMove() {},
    stopDragFollow() {},
    throwSpaceOf: () => space,
    sendBounds(x: number, y: number) {
      this.pos = { x, y };
    },
    startSquash(video: unknown, depth: number) {
      assert.equal(video, this.videoB);
      depths.push(depth);
    },
  });
  pet.startThrow(x, y, vx, vy);
  function tick(ms = 1000 / 60) {
    time += ms;
    queue.shift()!();
    return pet.pos;
  }
  return { tick, depths };
}

test('高速落地后同帧离开底边仍挤压，下一次落地可再次触发', () => {
  // 分别在第一个子步和中间子步触底。
  for (const gap of [2, 18]) {
    const { tick, depths } = launch(200, floor - gap, 0, 2400);
    assert.ok(tick().y < floor - 1);
    assert.deepEqual(depths, [S.SQ_MAX_SQUASH]);
    for (let i = 0; i < 200 && depths.length === 1; i++) tick();
    assert.equal(depths.length, 2);
  }
});

test('离地不足 1px 时撞侧墙不算触底，随后真正落地才挤压', () => {
  const { tick, depths } = launch(0.2, floor - 0.8, -100, 0);
  assert.equal(tick().x, 0);
  assert.equal(depths.length, 0);
  tick();
  assert.equal(depths.length, 1);
});

test('贴地滑行连续接触地面只挤压一次', () => {
  const { tick, depths } = launch(200, floor, 1000, 0);
  for (let i = 0; i < 30; i++) tick();
  assert.deepEqual(depths, [S.landingSquash(0)]);
});

test('上下屏接缝可穿过，不触发落地挤压', () => {
  const space = S.throwSpace({ areas: [area, { ...area, y: area.height }], size: single.size, sideAllow: 0 });
  const { tick, depths } = launch(200, floor - 2, 0, 2400, space);
  for (let i = 0; i < 3; i++) assert.ok(tick().y > floor);
  assert.equal(depths.length, 0);
});

test('长帧仍按原有子步时间推进，不额外截短整帧', () => {
  const { tick } = launch(200, 100, 1000, 0);
  assert.ok(Math.abs(tick(80).x - 280) < 1e-9);
});
