/** Hermes 提醒快照与链接边界的最小契约。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHermesAlertPager, readHermesAlerts, safeHermesUrl, selectHermesAlerts } from './hermes-alerts.ts';
import { resolveLeafPath } from './state.ts';
import { decideBubbleSlot } from '../client/pet/card/bubble-slots.ts';

test('链接白名单拒绝执行协议、凭据、畸形编码与多段 Hermes 路径', () => {
  for (const url of [
    'javascript:alert(1)',
    'file:///secret',
    'dsh://open/',
    'dsh://open/session-1',
    'dsh://open?session=x',
    'dsh://other',
    'DSH://open',
    'https://user:pass@example.test',
    'hermes://open/a/b',
    'hermes://open/id?cmd=x',
    'hermes://open/%GG',
    'hermes://open/%00',
    'hermes://open/..',
    'hermes://open/%2e%2e',
    'hermes://other/id',
    'https://example.test\\evil',
    '',
    null,
  ]) {
    assert.equal(safeHermesUrl(url), undefined, String(url));
  }
  assert.equal(safeHermesUrl('hermes://open/a%2Fb%20c'), 'hermes://open/a%2Fb%20c');
  assert.equal(safeHermesUrl('dsh://open'), 'dsh://open');
  assert.equal(
    safeHermesUrl('https://example.test/#/profiles/local/sessions/a'),
    'https://example.test/#/profiles/local/sessions/a',
  );
});

test('快照过滤非法条目和重复 ID，非法 URL 只禁用查看，stale 保留旧提醒', () => {
  const snapshot = readHermesAlerts({
    counter: 1,
    data: {
      petId: 'blue',
      stale: true,
      alerts: [
        { id: 'one', title: '<script>', message: '确认提醒', url: 'javascript:evil()' },
        { id: 'one', title: 'duplicate', message: '' },
        { id: '', title: 'invalid', message: '' },
        { id: 'two', title: 'second', message: '', url: 'hermes://open/id' },
      ],
    },
  });
  assert.equal(snapshot?.alerts.length, 2);
  assert.equal(snapshot?.stale, true);
  assert.equal(selectHermesAlerts(snapshot, 'blue', false)[0]?.id, 'one');
  assert.equal(selectHermesAlerts(snapshot, 'blue', false)[0]?.url, undefined);
  assert.deepEqual(selectHermesAlerts(snapshot, 'other', false), []);
  assert.deepEqual(selectHermesAlerts(snapshot, 'blue', true), []);
  for (const data of [
    null,
    {},
    { petId: 'blue', stale: false, alerts: 'invalid' },
    { petId: '', stale: false, alerts: [] },
  ]) {
    assert.equal(readHermesAlerts({ counter: 1, data }), null);
  }
  assert.deepEqual(resolveLeafPath('sections.hermesAlerts'), { where: 'section', name: 'hermesAlerts' });
});

test('剩余额度只接收非负安全整数，旧快照或非法额度不影响提醒', () => {
  const values = [undefined, null, false, '0', -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 0, 100, 101];
  const alerts = values.map((historyRemaining, i) => ({ id: String(i), title: '虎妞', message: '', historyRemaining }));
  const view = readHermesAlerts({ counter: 1, data: { petId: 'blue', alerts, stale: false } });
  assert.deepEqual(
    view?.alerts.map((a) => a.historyRemaining),
    [...Array(7).fill(undefined), 0, 100, 101],
  );
});

test('Hermes 槽让位于用户待办，压过工作与说话，不修改它们的输入', () => {
  const input = {
    todoOn: false,
    hermesOn: true,
    workTerminal: true,
    workOn: true,
    workText: '完成',
    workStatusEnabled: true,
    whisperOn: true,
    whisperText: '在',
  };
  assert.equal(decideBubbleSlot(input), 'hermes');
  assert.equal(decideBubbleSlot({ ...input, todoOn: true }), 'todo');
  assert.equal(decideBubbleSlot({ ...input, hermesOn: false }), 'work-terminal');
  assert.equal(input.workOn, true);
  assert.equal(input.whisperOn, true);
});

const items = (...ids: string[]) => ids.map((id) => ({ id, title: id, message: '' }));
const at = (page: ReturnType<ReturnType<typeof createHermesAlertPager>['sync']>) =>
  page && `${page.alert.id} ${page.index + 1}/${page.count}`;

test('翻页只移动位置：两端夹住，看过的记下来，空列表没有当前条', () => {
  const pager = createHermesAlertPager();
  assert.equal(pager.sync([]), null);
  assert.equal(at(pager.sync(items('a', 'b', 'c'))), 'a 1/3');
  assert.equal(at(pager.move(-1)), 'a 1/3');
  assert.deepEqual(pager.viewed(), ['a']);
  assert.equal(at(pager.move(1)), 'b 2/3');
  assert.equal(at(pager.move(1)), 'c 3/3');
  assert.equal(at(pager.move(1)), 'c 3/3');
  assert.equal(at(pager.move(-1)), 'b 2/3');
  assert.deepEqual(pager.viewed(), ['a', 'b', 'c']);
});

test('列表变化时停在当前条；更靠前的新提醒插队显示；当前条没了去下一条没看过的', () => {
  const pager = createHermesAlertPager();
  pager.sync(items('a', 'b'));
  pager.move(1);
  assert.equal(at(pager.sync(items('a', 'b', 'c'))), 'b 2/3', '排在后面的新提醒不打断');
  assert.equal(at(pager.sync(items('urgent', 'a', 'b', 'c'))), 'urgent 1/4', '优先级更高的新提醒照旧先显示');
  assert.equal(at(pager.sync(items('a', 'b', 'c'))), 'c 3/3', '看过的跳过');
  assert.equal(at(pager.sync(items('a', 'b'))), 'b 2/2', '全看过就停在末尾');
  assert.deepEqual(pager.viewed(), ['a', 'b']);
});
