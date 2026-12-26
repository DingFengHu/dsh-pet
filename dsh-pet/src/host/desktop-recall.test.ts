/**
 * 召回与隐藏的行为契约（runtime/electron-helper/main/recall.js）。
 *
 * 召回要把「不见了」的几种来路一次收掉：隐藏的窗口重新显示、沉底的窗口重新钉进置顶带、
 * 渲染端收到回到初始位置的消息。窗口全由测试注入，不需要真的 Electron。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';

interface RecallApi {
  isHidden(): boolean;
  hide(): void;
  show(): void;
  recall(): void;
  reset(): void;
}
interface RecallModule {
  createRecall(deps: Record<string, unknown>): RecallApi;
}

const { createRecall } = createRequire(import.meta.url)('../../runtime/electron-helper/main/recall.js') as RecallModule;

test('真实窗口表：关闭即撤下碰撞状态，主动召回只补缺失窗口，清空后不复活', () => {
  const { createWindows } = createRequire(import.meta.url)('../../runtime/electron-helper/main/windows.js');
  const original = process.env.DSH_PET_PETS;
  let nextId = 0;
  let lastBroadcast: string[] = [];
  class FakeWindow extends EventEmitter {
    id = ++nextId;
    gone = false;
    index = '';
    webContents = Object.assign(new EventEmitter(), {
      setBackgroundThrottling() {},
      isDestroyed: () => this.gone,
      isCrashed: () => false,
      send(channel: string, states: object) {
        if (channel === 'pet:flight-states') lastBroadcast = Object.keys(states);
      },
    });
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setSkipTaskbar() {}
    isVisible() {
      return true;
    }
    isDestroyed() {
      return this.gone;
    }
    async loadFile(_file: string, opts: { query: { petIndex: string } }) {
      this.index = opts.query.petIndex;
    }
    destroy() {
      this.gone = true;
      this.emit('closed');
    }
  }
  const pets = createWindows({
    BrowserWindow: FakeWindow,
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ id: 1 }) },
    helperDir: '.',
    buildDeskGeometry: () => ({ hull: { x: 0, y: 0, width: 1920, height: 1080 } }),
    dpi: { petScale: () => 1 },
    topmostLevel: () => '',
    taskbarWatchdogEnabled: false,
  });
  const recall = createRecall({ petWindows: pets, topmostLevel: 'screen-saver' });
  const { windows, petStates } = pets.state;
  try {
    process.env.DSH_PET_PETS = JSON.stringify([{ id: 'a' }, { id: 'b' }]);
    pets.create();
    const a = windows.get('a');
    pets.updatePetState('a', { x: 1 });
    pets.updatePetState('b', { x: 2 });
    windows.get('b').destroy();
    assert.deepEqual([...windows.keys()], ['a']);
    assert.deepEqual(lastBroadcast, ['a']);
    assert.equal(petStates.has('b'), false);
    recall.recall();
    assert.equal(windows.get('a'), a);
    assert.equal(windows.get('b')?.index, '1');
    recall.recall();
    assert.equal(nextId, 3);
    pets.closeAll();
    assert.equal(petStates.size, 0);
    process.env.DSH_PET_PETS = '[{"id":"a"}]';
    pets.create();
    recall.recall();
    pets.updatePetState('a', { x: 3 });
    assert.deepEqual([...windows.keys()], ['a']);
    assert.deepEqual(lastBroadcast, ['a']);
    process.env.DSH_PET_PETS = '[]';
    pets.closeAll();
    recall.recall();
    assert.equal(windows.size, 0);
  } finally {
    pets.closeAll();
    pets.stopTaskbarWatchdog();
    if (original === undefined) delete process.env.DSH_PET_PETS;
    else process.env.DSH_PET_PETS = original;
  }
});

/** 假窗口：记录收到的调用。 */
function fakeWindow(options: { visible?: boolean; destroyed?: boolean; crashed?: boolean } = {}) {
  const calls: string[] = [];
  let visible = options.visible ?? true;
  return {
    calls,
    isDestroyed: () => options.destroyed === true,
    isVisible: () => visible,
    showInactive: () => {
      visible = true;
      calls.push('showInactive');
    },
    hide: () => {
      visible = false;
      calls.push('hide');
    },
    setAlwaysOnTop: (flag: boolean, level: string) => calls.push(`top:${flag}:${level}`),
    webContents: {
      send: (channel: string) => calls.push(`send:${channel}`),
      isCrashed: () => options.crashed === true,
    },
  };
}

function harness(windows: Array<ReturnType<typeof fakeWindow>>) {
  const offTaskbar: unknown[] = [];
  const changes: boolean[] = [];
  const rebuilds: string[] = [];
  const existing = new Map(windows.map((w, i) => [String(i), w]));
  const recall = createRecall({
    petWindows: {
      state: { windows: existing },
      keepOffTaskbar: (win: unknown) => offTaskbar.push(win),
      closeAll: () => {
        existing.clear();
        rebuilds.push('closeAll');
      },
      create: () => {
        if (!existing.size) rebuilds.push('create');
      },
    },
    topmostLevel: 'screen-saver',
    onChange: (hidden: boolean) => changes.push(hidden),
  });
  return { recall, offTaskbar, changes, rebuilds };
}

describe('createRecall', () => {
  test('召回：隐藏的窗口重新显示，所有窗口重钉置顶，再通知渲染端回家', () => {
    const shown = fakeWindow();
    const hidden = fakeWindow({ visible: false });
    const { recall, offTaskbar, changes, rebuilds } = harness([shown, hidden]);
    recall.recall();
    assert.deepEqual(shown.calls, ['top:true:screen-saver', 'send:pet:go-home']);
    assert.deepEqual(hidden.calls, ['showInactive', 'top:true:screen-saver', 'send:pet:go-home']);
    assert.equal(offTaskbar.length, 2, '显示后要再摘一次任务栏按钮');
    assert.equal(recall.isHidden(), false);
    assert.deepEqual(changes, [false]);
    assert.deepEqual(rebuilds, [], '渲染进程都活着时不重建窗口');
  });

  test('召回：渲染进程已死的空壳窗口关掉重建，不再往里发消息', () => {
    const alive = fakeWindow();
    const dead = fakeWindow({ crashed: true });
    const { recall, changes, rebuilds } = harness([alive, dead]);
    recall.hide();
    recall.recall();
    assert.deepEqual(rebuilds, ['closeAll', 'create']);
    assert.equal(dead.calls.includes('send:pet:go-home'), false);
    assert.equal(recall.isHidden(), false, '新窗口是显示的');
    assert.deepEqual(changes, [true, false]);
  });

  test('召回：一个活窗口都没有（上次重建途中又死了、窗口已销毁）也重建', () => {
    const empty = harness([]);
    empty.recall.recall();
    assert.deepEqual(empty.rebuilds, ['closeAll', 'create']);
    const destroyed = harness([fakeWindow({ destroyed: true })]);
    destroyed.recall.recall();
    assert.deepEqual(destroyed.rebuilds, ['closeAll', 'create']);
  });

  test('隐藏与显示不触发重建', () => {
    const { recall, rebuilds } = harness([fakeWindow({ crashed: true })]);
    recall.hide();
    recall.show();
    assert.deepEqual(rebuilds, []);
  });

  test('隐藏 → 显示：切换状态并通知托盘；显示不让宠物回家', () => {
    const win = fakeWindow();
    const { recall, changes } = harness([win]);
    recall.hide();
    assert.equal(recall.isHidden(), true);
    assert.equal(win.isVisible(), false);
    recall.show();
    assert.equal(recall.isHidden(), false);
    assert.equal(win.isVisible(), true);
    assert.equal(win.calls.includes('send:pet:go-home'), false, '显示只是露面，位置不动');
    assert.deepEqual(changes, [true, false]);
  });

  test('已销毁的窗口一律跳过', () => {
    const dead = fakeWindow({ destroyed: true });
    const { recall } = harness([dead]);
    recall.recall();
    recall.hide();
    recall.show();
    assert.deepEqual(dead.calls, []);
  });

  test('隐藏后召回：一样回到显示状态', () => {
    const win = fakeWindow();
    const { recall } = harness([win]);
    recall.hide();
    recall.recall();
    assert.equal(recall.isHidden(), false);
    assert.equal(win.isVisible(), true);
  });

  test('reset：窗口重建后状态归位为显示', () => {
    const { recall, changes } = harness([fakeWindow()]);
    recall.hide();
    recall.reset();
    assert.equal(recall.isHidden(), false);
    assert.deepEqual(changes, [true, false]);
  });
});
