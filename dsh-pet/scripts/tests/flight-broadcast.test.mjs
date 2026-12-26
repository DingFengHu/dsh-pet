/** 桌面跨窗碰撞消息：单窗免广播，多个窗口共用一个发送周期。 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { createWindows } = createRequire(import.meta.url)('../../runtime/electron-helper/main/windows.js');

function setup(t, count) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pets = createWindows({});
  const sent = [];
  for (let i = 0; i < count; i++) {
    pets.state.windows.set('p' + i, {
      id: i,
      isDestroyed: () => false,
      webContents: { send: (channel, states) => sent.push({ i, channel, states }) },
      destroy() {},
    });
  }
  return { pets, sent };
}

test('单宠飞行仍逐帧更新位置与速度，不发给自己', (t) => {
  const { pets, sent } = setup(t, 1);
  for (let i = 0; i < 60; i++) {
    pets.updatePetState('p0', { x: i, vx: 60 - i });
    t.mock.timers.tick(17);
    assert.equal(pets.state.petStates.get('p0').x, i);
    assert.equal(pets.state.petStates.get('p0').vx, 60 - i);
  }
  assert.equal(sent.length, 0);
});

test('多宠合并一帧内的变化，保留最后速度与尺寸，重复状态不广播', (t) => {
  const { pets, sent } = setup(t, 2);
  pets.updatePetState('p1', { x: 32 });
  for (let i = 0; i < 60; i++) pets.updatePetState('p0', { x: i, vx: 60 - i, size: 360 });
  t.mock.timers.tick(15);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(
    sent.map((m) => m.i),
    [0, 1],
  );
  assert.equal(sent[0].channel, 'pet:flight-states');
  assert.equal(sent[0].states.p0.x, 59);
  assert.equal(sent[1].states.p1.x, 32);
  pets.updatePetState('p0', { x: 59, vx: 1, size: 360 });
  t.mock.timers.tick(16);
  assert.equal(sent.length, 2);
  pets.updatePetState('p0', { vx: 0, size: 480 });
  t.mock.timers.tick(16);
  assert.equal(sent.length, 4);
  assert.equal(sent[2].states.p0.vx, 0);
  assert.equal(sent[2].states.p0.size, 480);
  assert.equal(sent[0].states.p0.vx, 1);
});

test('主动刷新和批量重建均撤销排队的广播', (t) => {
  const { pets, sent } = setup(t, 2);
  pets.updatePetState('p0', { x: 1 });
  pets.broadcastPetStates();
  t.mock.timers.tick(16);
  assert.equal(sent.length, 2);
  pets.updatePetState('p0', { x: 2 });
  const next = pets.state.windows.get('p1');
  pets.closeAll();
  pets.state.windows.set('p1', next);
  t.mock.timers.tick(16);
  assert.equal(sent.length, 2);
});
