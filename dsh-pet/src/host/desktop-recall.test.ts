/**
 * 召回与隐藏的行为契约（runtime/electron-helper/main/recall.js）。
 *
 * 召回要把「不见了」的几种来路一次收掉：隐藏的窗口重新显示、沉底的窗口重新钉进置顶带、
 * 渲染端收到回到初始位置的消息。窗口全由测试注入，不需要真的 Electron。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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
  const recall = createRecall({
    petWindows: {
      state: { windows: new Map(windows.map((w, i) => [String(i), w])) },
      keepOffTaskbar: (win: unknown) => offTaskbar.push(win),
      closeAll: () => rebuilds.push('closeAll'),
      create: () => rebuilds.push('create'),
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
