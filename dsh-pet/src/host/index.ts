/**
 * 插件入口：Cordis 插件，把 host 半侧的配置、路由、斜杠命令、轮询与桌面 Helper 装配到 ctx。
 * 装配顺序不能改：`getHandlePetRoute` 惰性取用（`httpRoute` 在本函数后段才创建），`startHelper` 必须最后调用。
 * @module dsh-pet/src/host/index
 */
import { createHostSetup } from './plugin/setup.ts';
import { flattenPetList, readAllConfig } from './config.ts';
import { createHttpRoute, registerHttpRoute } from './plugin/http-route.ts';
import { registerLifecycle } from './plugin/lifecycle.ts';
import { registerSessionWatch } from './plugin/session-watch.ts';
import { createDesktopHelper } from './plugin/desktop-helper.ts';
import { createSessionNotify } from './plugin/session-notify.ts';
import { createPetLookup } from './plugin/pet-lookup.ts';
import { createDownloadReport } from './plugin/download-report.ts';
import { createWorkStatusBridge } from './plugin/work-status-bridge.ts';
import { registerTodoReminders } from './plugin/todo-reminders.ts';
import { displayCovers } from './surface.ts';
import { createQuietCheck } from './voice/quiet.ts';
import { createVoiceService } from './voice/speak.ts';
import { TODO_FILE_NAME, TodoStore } from './todo/store.ts';
import { createHermesAlerts, externalSink, HERMES_STATE_FILE } from './hermes-alerts.ts';
import { startPetInbox } from './pet-inbox.ts';
import { startWindowsTaskWatch } from './windows-tasks.ts';
import { startHermesPolling } from './hermes-poll.ts';
import { startHuniuInbox } from './huniu-inbox.ts';
import { createUsageService } from './usage/index.ts';
import { createSreAlerts } from './sre-alerts.ts';
import { join } from 'node:path';
import type { PetRouteDeps } from './routes/types.ts';

/** 插件行 id（与 cordis.patch.yml 一致） */
export const name = 'pet';
/** 需要注入的服务：webServer（路由）+ connection（桌面 Helper 打开 DSH 用的已鉴权站点 URL） */
export const inject = ['webServer', 'connection'];

/** 宿主插件主体：注册 `/dsh-pet-7340` 前缀路由；ctx 暂用 any（peer 类型包本地不可解析）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- DSH 注入的 ctx（webServer/locale 等 service 无静态类型）
export function apply(ctx: any): void {
  const setup = createHostSetup(ctx);
  const {
    userRoot,
    log,
    configPaths,
    thumbUserRoot,
    state,
    playback,
    workStatus,
    EXTERNAL_WORK_SESSION,
    nextExternalWorkSeq,
  } = setup;
  const workStatusBridge = createWorkStatusBridge({ state, workStatus, EXTERNAL_WORK_SESSION });
  const { publishWorkStatus, stopWorkStatusFlush } = workStatusBridge;
  const downloadReport = createDownloadReport({
    EXTERNAL_WORK_SESSION,
    nextExternalWorkSeq,
    publishWorkStatus,
    workStatus,
  });
  const { reportDownload, stopDownloadSlotTimer } = downloadReport;
  const petLookup = createPetLookup({ state });
  const { lock } = petLookup;
  const sessionNotify = createSessionNotify({ ctx, publishWorkStatus, state, workStatus });
  const {
    pushNotifyFrame,
    turnFlags,
    terminalTimers,
    lastTodoText,
    lastReplyText,
    toolsInFlight,
    cancelTerminalCleanup,
    scheduleTerminalCleanup,
    notifyActivityTimers,
    scheduleCompletionNotify,
  } = sessionNotify;
  /** 当前生效宠物列表：成品配置拍平（合并器已保证 id 唯一、字段填满），桌面模式与待办提醒共用。 */
  const effectivePetList = (): Record<string, unknown>[] => flattenPetList(readAllConfig(configPaths));
  const desktopOnly = setup.optionalService('petDesktopOnly') === true;
  const reminderPets = () =>
    effectivePetList().filter((pet) =>
      desktopOnly ? displayCovers('desktop', String(pet.display)) : pet.display !== 'none',
    );

  // 待办清单：一份用户级数据（不分宠物），落盘在插件数据根；提醒循环与 /todos 路由共用同一个实例。
  const todos = new TodoStore({ file: join(userRoot, TODO_FILE_NAME), log });
  const hermesAlerts = createHermesAlerts({
    file: join(userRoot, HERMES_STATE_FILE),
    state,
    petId: () => {
      try {
        const pets = reminderPets();
        return String(pets.find((pet) => pet.id === 'main')?.id ?? pets[0]?.id ?? '');
      } catch {
        return '';
      }
    },
  });
  ctx.effect(() => startHermesPolling({ userRoot, alerts: hermesAlerts }), 'dsh-pet: Hermes read-only alerts');
  ctx.effect(
    () => startHuniuInbox({ userRoot, alerts: hermesAlerts, log: (line) => log.info?.(line) }),
    'dsh-pet: 虎妞单向收件口',
  );
  ctx.effect(
    () => startPetInbox({ userRoot, sink: externalSink(hermesAlerts) }),
    'dsh-pet: Claude/Windows 提醒收件目录',
  );
  ctx.effect(
    () => startWindowsTaskWatch({ userRoot, sink: externalSink(hermesAlerts), log: (line) => log.info?.(line) }),
    'dsh-pet: Windows 计划任务失败巡检',
  );

  const desktopHelper = createDesktopHelper({
    ctx,
    configPaths,
    effectivePetList,
    log,
    reportDownload,
    thumbUserRoot,
    // 惰性取用：handlePetRoute 在下方装配，Helper 只在启动/收请求时才真正调用它
    getHandlePetRoute: () => httpRoute.handlePetRoute,
  });
  const { startHelper, stopHelper, markDisposed } = desktopHelper;
  // AI 用量面板：打开时页面轮询；关着时后台预热不开浏览器标签的来源，点开即是新数
  const usage = createUsageService(userRoot);
  // 报警收件箱：只读 SRE 收件箱看板，面板打开时才读
  const sreAlerts = createSreAlerts({ userRoot });
  const stopUsageWarm = usage.startBackground();

  const deps: PetRouteDeps = {
    ...setup,
    ...petLookup,
    ...workStatusBridge,
    ...desktopHelper,
    requestRestart: () => {
      // 先更新未读提醒的接收者，再让新窗口首拉状态。切换显示不等下次推送。
      hermesAlerts.refreshTarget();
      return desktopHelper.requestRestart();
    },
    ...sessionNotify,
    ctx,
    todos,
    hermesAlerts,
    usage,
    sreAlerts,
    // 语音合成：缓存落 userRoot，失败只留日志，不打断宿主
    voice: createVoiceService({ userRoot, log }),
    // 剪映运行时静音：只在快出声时查进程，没有常驻轮询
    isQuiet: createQuietCheck({ log }),
  };
  const httpRoute = createHttpRoute(deps);
  registerHttpRoute(ctx, httpRoute.handlePetRoute);

  registerSessionWatch({
    ctx,
    cancelTerminalCleanup,
    lastTodoText,
    lastReplyText,
    notifyActivityTimers,
    publishWorkStatus,
    pushNotifyFrame,
    scheduleCompletionNotify,
    scheduleTerminalCleanup,
    terminalTimers,
    toolsInFlight,
    turnFlags,
    workStatus,
  });

  // 待办提醒：随插件生命周期起停；锁被第三方持有时由 pickReminderSpeaker 跳过该宠物。
  // 播报开关现读现用：改配置后下一次提醒即生效，不必重启。
  registerTodoReminders({
    ctx,
    effectivePetList: reminderPets,
    isVoiceTodoEnabled: () => readAllConfig(configPaths).main?.voiceTodoEnabled === true,
    lock,
    log,
    state,
    todos,
    waiterCount: () => state.waiterCount(),
  });

  registerLifecycle({
    ctx,
    lock,
    markDisposed,
    playback,
    state,
    stopDownloadSlotTimer: () => {
      stopDownloadSlotTimer();
      stopUsageWarm();
    },
    stopHelper,
    stopWorkStatusFlush,
  });

  // 路由就绪后拉起桌面 Helper（Electron 缺失时仅告警，不影响 DSH 与浏览器 overlay）
  startHelper();
}
