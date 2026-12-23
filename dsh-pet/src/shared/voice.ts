/**
 * 端侧语音播报：按 `say` 叶子决定这一句要不要念，以及合成请求与播放。
 *
 * 两端各判各的：叶子里的 `voiceTo` 指向哪一端，就只有那一端出声；缺省 = 谁都不念。
 * 网页端另加一道「页面可见」——被切到后台的页面没人看，出声只是打扰。
 * 音色、总开关与音量经 `setVoiceConfig` 从成品配置注入；手动点播（对话面板的喇叭）不受这些门控。
 * 每句的开始与结束经 {@link subscribeVoiceUtterance} 广播出去：说话气泡靠它决定何时收起。
 * 不负责合成与缓存：那些在宿主侧（`/voice/speak`）。
 * @module dsh-pet/src/shared/voice
 */
import { ROUTE_PATH } from './constants.ts';
import type { VoiceTarget } from './state.ts';

/** 当前音色；空串 = 不指定，由宿主用默认音色。 */
let voiceName = '';
/** 播报总开关；只有成品配置明确为 true 才播。 */
let voiceEnabled = false;
/** 播放音量系数（0–1，1 = 最大音量）；两端共用，只作用于播放，不影响已合成好的音频。 */
let voiceVolume = 1;
/** 本端是网页端还是桌面端；`null` = 还没声明，此时不按叶子播放。 */
let surface: VoiceTarget | null = null;
/** 接口基址：网页端是同源前缀，桌面端由 `setVoiceBase` 换成 bridge 地址。 */
let voiceBase = ROUTE_PATH;
/** 配置是否已就绪；网页端由 `setVoiceConfig` 置位，桌面端首次播放时懒加载。 */
let configLoaded = false;
/** 当前播报状态；气泡据此显示图标。 */
let voiceState: VoiceState = 'idle';
/** 状态订阅者：两端的说话气泡据此渲染图标。 */
const stateListeners = new Set<(state: VoiceState) => void>();
/** 播报开始/结束的订阅者：说话气泡据此挂起与收尾。 */
const utteranceListeners = new Set<(event: VoiceUtteranceEvent) => void>();
/** 播报序号；每次决定要念一句就自增，用来让气泡丢掉迟到的「上一句播完了」。 */
let utteranceSeq = 0;

/** 语音播报对外的四种状态；只用于展示，不接受外部驱动。`failed` = 这次合成没成功。 */
export type VoiceState = 'idle' | 'loading' | 'ready' | 'failed';

/**
 * 一句播报的开始与结束事件。
 *
 * `text` 是气泡上的原文，不是送合成的截断文本——气泡要按它认句：同一页面上的多只宠物
 * 共用这份模块单例状态，不认句就会把别人那一句算到自己头上。
 */
export type VoiceUtteranceEvent =
  | { readonly kind: 'start'; readonly seq: number; readonly text: string }
  | { readonly kind: 'end'; readonly seq: number; readonly text: string };

/**
 * 自动播报最多念多少字。
 *
 * 气泡照旧显示全文，只有念的部分截断：一句 500 字能合成几分钟，那段时间气泡无事可做，
 * 用户还会被拖着听半分钟。60 字约 15 秒语音，与气泡的挂起上限配套。
 */
export const VOICE_SPEECH_MAX_CHARS = 60;

/**
 * 客户端等合成结果的上限（ms）。
 *
 * 比宿主侧的总超时（28s）再宽一点：让宿主先超时并回结构化失败，
 * 客户端这道只是兜底，避免上游挂住时气泡上的转圈永远停不下来。
 */
const SPEAK_TIMEOUT_MS = 30_000;

/**
 * 合成请求的超时信号；自动播报与手动点播共用同一份口径。
 * @param extra - 可选的外部中止信号（推送被「知道了」时用），与超时任一触发即中止。
 */
function speakSignal(extra?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SPEAK_TIMEOUT_MS);
  return extra ? AbortSignal.any([timeout, extra]) : timeout;
}

/**
 * 一条正在合成或播放的推送朗读。`key` 是提醒 id：点「知道了」只停这一条，不误伤别的声音。
 * `release` 在音频就绪后才有：暂停并释放 blob。
 */
interface AlertPlayback {
  readonly key: string;
  readonly controller: AbortController;
  release: (() => void) | null;
}

/** 还没念完的推送朗读；念完、失败或被停止都会移出。 */
const alertPlaybacks = new Set<AlertPlayback>();

/** 切换状态并通知订阅者；同值不重复通知。 */
function setVoiceState(next: VoiceState): void {
  if (voiceState === next) return;
  voiceState = next;
  for (const listener of stateListeners) listener(next);
}

/**
 * 读当前播报状态；桌面端在重绘气泡时直接取（它没有 react 的订阅机制）。
 * @returns `idle` / `loading` / `ready`。
 */
export function getVoiceState(): VoiceState {
  return voiceState;
}

/**
 * 订阅播报状态；订阅时会立刻收到当前值。
 * @param listener - 状态变化回调。
 * @returns 取消订阅；组件卸载/气泡关闭时必须调用。
 */
export function subscribeVoiceState(listener: (state: VoiceState) => void): () => void {
  stateListeners.add(listener);
  listener(voiceState);
  return () => {
    stateListeners.delete(listener);
  };
}

/**
 * 订阅每句播报的开始与结束；不补发历史状态，只报后续事件。
 *
 * @param listener - 事件回调：`start` 表示已经决定要念这一句（合成开始），
 *   `end` 表示播完、合成失败或超时——三种结局都会报一次，气泡不必自己判超时。
 * @returns 取消订阅；卡片卸载或气泡关闭时必须调用。
 */
export function subscribeVoiceUtterance(listener: (event: VoiceUtteranceEvent) => void): () => void {
  utteranceListeners.add(listener);
  return () => {
    utteranceListeners.delete(listener);
  };
}

/** 广播一次播报事件；单个订阅者抛错不能挡住其余订阅者。 */
function emitUtterance(event: VoiceUtteranceEvent): void {
  for (const listener of utteranceListeners) listener(event);
}

/**
 * 取真正送合成的那一段：超长时在句读处截断，不把一句话切在半截。
 *
 * @param text - 气泡上的原文。
 * @returns 不超过 {@link VOICE_SPEECH_MAX_CHARS} 的正文；原文够短时原样返回。
 */
export function speechSlice(text: string): string {
  if (text.length <= VOICE_SPEECH_MAX_CHARS) return text;
  const head = text.slice(0, VOICE_SPEECH_MAX_CHARS);
  const cut = Math.max(
    ...['。', '！', '？', '；', '，', '.', '!', '?', ';', ','].map((mark) => head.lastIndexOf(mark)),
  );
  // 句读太靠前就不值得截在那里：宁可硬切，也别只念出半句话。
  return cut >= VOICE_SPEECH_MAX_CHARS / 2 ? head.slice(0, cut + 1) : head;
}

/**
 * 换掉接口基址；桌面端在模块加载时调一次（`file://` 页面不能用相对路径）。
 * @param base - 已含前缀的地址，如 `dsh-pet-bridge://dsh-pet/dsh-pet-7340`。
 */
export function setVoiceBase(base: unknown): void {
  if (typeof base === 'string' && base) voiceBase = base;
}

/**
 * 声明本端是网页端还是桌面端；两端各自在启动时调一次。
 * 没声明时不按 `say` 叶子播放——宁可没声音，也不替另一端出声。
 * @param next - `web` / `desktop`；其余值忽略。
 */
export function setSurface(next: unknown): void {
  if (next === 'web' || next === 'desktop') surface = next;
}

/**
 * 记录成品配置里的音色、总开关与音量；网页端在读到 `/config` 时调一次。
 * 调用即视为配置已就绪，后续播放不再自己去拉。
 * @param name - 音色 id（非字符串按未指定处理）。
 * @param enabled - 播报总开关（严格 `=== true` 才算开启）。
 * @param volume - 音量系数（0–1）；缺省或非数值按最大音量播放。
 */
export function setVoiceConfig(name: unknown, enabled: unknown, volume?: unknown): void {
  voiceName = typeof name === 'string' ? name : '';
  voiceEnabled = enabled === true;
  voiceVolume = clampVolume(volume);
  configLoaded = true;
}

/** 把音量收敛到 0–1；非数值按最大音量（1）处理——脏配置不该把声音悄悄变成 0。 */
function clampVolume(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

/** 当前播报总开关（右键菜单据此显示「朗读：开 / 关」）。 */
export function isVoiceEnabled(): boolean {
  return voiceEnabled;
}

/**
 * 只改播报总开关（右键菜单切换后本窗口立即生效，不等 Helper 重启）；音色与音量不动。
 * @param enabled - 新的总开关（严格 `=== true` 才算开启）。
 */
export function setVoiceEnabled(enabled: unknown): void {
  voiceEnabled = enabled === true;
}

/**
 * 推送气泡（Hermes / Claude / Windows / 虎妞）出现时念一句；受同一个播报总开关控制。
 * 用户 2026-11-06 要求：推送也跟「语音播报」开关走，关掉就只弹气泡不出声。
 * 只在桌面端念（推送气泡同时可能出现在网页端，两端都念会叠声）。
 * @param text - 要念的整句（标题 + 正文），超长由 speechSlice 截断。
 * @param key - 提醒 id；{@link stopAlertSpeech} 按它停掉这一条。
 */
export function speakAlert(text: string, key = ''): void {
  if (!text || surface !== 'desktop') return;
  const playback: AlertPlayback = { key, controller: new AbortController(), release: null };
  alertPlaybacks.add(playback);
  void speakIfEnabled(text, playback).finally(() => {
    // 没拿到音频（关着、失败、被停）就到此为止；拿到了则由播完回调移出。
    if (!playback.release) alertPlaybacks.delete(playback);
  });
}

/**
 * 停掉某条推送的朗读（用户 2026-11-08 要求：点「知道了」就别再念这一条）。
 * 还在合成就中止请求、不再播放；已经在播就立即暂停。其它提醒和普通说话不受影响。
 * @param key - 提醒 id，与 {@link speakAlert} 传入的一致。
 */
export function stopAlertSpeech(key: string): void {
  for (const playback of alertPlaybacks) {
    if (playback.key !== key) continue;
    alertPlaybacks.delete(playback);
    playback.controller.abort();
    playback.release?.();
  }
}

/** 懒加载成品配置；失败按「不播」处理，且只试一次（避免每句都发请求）。 */
async function loadConfigOnce(): Promise<void> {
  if (configLoaded) return;
  try {
    const response = await fetch(voiceBase + '/config', { cache: 'no-store' });
    const body = (await response.json()) as { main?: Record<string, unknown> } | null;
    const main = body?.main;
    voiceName = typeof main?.voiceName === 'string' ? main.voiceName : '';
    voiceEnabled = main?.voiceEnabled === true;
    voiceVolume = clampVolume(main?.voiceVolume);
    // 只有成功才置位：拉不到（bridge 还没就绪 / 瞬时故障）留给下一句重试——
    // 否则一次失败就把这一端永久静音了。
    configLoaded = true;
  } catch {
    /* 拉不到就保持关闭：宁可没声音，也不乱播 */
  }
}

/**
 * 按 `say` 叶子播放：叶子指定了本端、且总开关开着才念。
 *
 * 三个门依次是：叶子有没有点名本端 → 网页端页面是否可见 → 成品配置的总开关。
 * 任何一道没过都只把状态归回 `idle`，气泡照常显示，不打断渲染。
 *
 * @param say - 要念的那一句：`text` 正文，`voiceTo` 该由哪一端念。
 */
export function playSayVoice(say: { readonly text: string; readonly voiceTo?: VoiceTarget }): void {
  const isMine = say.voiceTo !== undefined && say.voiceTo === surface;
  if (!say.text || !isMine) {
    setVoiceState('idle');
    return;
  }
  if (surface === 'web' && typeof document !== 'undefined' && document.hidden) {
    setVoiceState('idle');
    return;
  }
  void speakIfEnabled(say.text); // 不 await：播放是旁路，不能挡住气泡与动画
}

/** 问宿主「现在该不该静音」的上限（ms）；比宿主查进程的 5s 上限略宽。 */
const QUIET_TIMEOUT_MS = 6_000;

/**
 * 现在该不该静音：剪映在运行时宿主答 true（用户 2026-12-22 要求）。
 * 自动朗读与点击音效出声前各问一次；手动点播是用户明确要听，不问。
 * @returns 该静音为 true；问不到按 false，照常出声。
 */
export async function isQuietNow(): Promise<boolean> {
  try {
    const response = await fetch(voiceBase + '/voice/quiet', {
      cache: 'no-store',
      signal: AbortSignal.timeout(QUIET_TIMEOUT_MS),
    });
    return ((await response.json()) as { quiet?: unknown } | null)?.quiet === true;
  } catch {
    return false;
  }
}

/** 确认配置后再播；桌面端首次调用会顺手拉一次 `/config`。 */
async function speakIfEnabled(text: string, playback?: AlertPlayback): Promise<void> {
  await loadConfigOnce();
  if (playback?.controller.signal.aborted) return;
  if (!voiceEnabled) {
    setVoiceState('idle');
    return;
  }
  // 必须在报 start 之前问：报了再收，气泡会按「念完了」提前消失。
  const quiet = await isQuietNow();
  if (playback?.controller.signal.aborted) return;
  if (quiet) {
    setVoiceState('idle');
    return;
  }
  const seq = ++utteranceSeq;
  // 先报开始再置 loading：气泡要靠这条事件挂起收起计时，晚一步它就可能已经收了。
  emitUtterance({ kind: 'start', seq, text });
  setVoiceState('loading');
  try {
    await speak(speechSlice(text), playback);
  } finally {
    // 成功、失败、超时都走这里：气泡在等这个收尾，漏一次就永远挂着。
    emitUtterance({ kind: 'end', seq, text });
  }
}

/** 请求合成并播放；任何一步失败都落到 `failed`（气泡上留一个静音喇叭，而不是干脆没图标）。 */
async function speak(text: string, playback?: AlertPlayback): Promise<void> {
  const stopped = (): boolean => playback?.controller.signal.aborted === true;
  /** 音频就绪后才有：释放 blob 并移出在途集合；play() 被拒时也靠它收尾。 */
  let finish: (() => void) | null = null;
  try {
    const response = await fetch(voiceBase + '/voice/speak', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(voiceName ? { voice: voiceName } : {}) }),
      signal: speakSignal(playback?.controller.signal),
    });
    if (stopped()) {
      setVoiceState('idle');
      return;
    }
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('audio')) {
      setVoiceState('failed');
      return;
    }
    const blob = await response.blob();
    // 合成期间被「知道了」：音频不再播放
    if (stopped()) {
      setVoiceState('idle');
      return;
    }
    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    audio.volume = voiceVolume;
    const done = (): void => {
      URL.revokeObjectURL(objectUrl);
      if (playback) alertPlaybacks.delete(playback);
    };
    finish = done;
    // 播完或出错都要释放，否则每句留一个 blob 引用
    audio.onended = done;
    audio.onerror = done;
    if (playback) {
      // 只停声音、不改共享的 voiceState：碎碎念角标可能正显示别的句子的状态。
      playback.release = () => {
        audio.pause();
        done();
      };
    }
    // 音频就绪即置 ready：喇叭表示「这句有语音」，不跟播放进度绑定
    setVoiceState('ready');
    await audio.play();
  } catch {
    /* 含超时：气泡已经显示，失败也不能反过来打断渲染，只把图标换成静音喇叭；被用户停掉不算失败 */
    if (stopped()) {
      setVoiceState('idle');
      return;
    }
    // play() 被拒（自动播放策略、设备故障）不一定触发 onerror：这里补一次收尾，免得条目和 blob 一直挂着。
    finish?.();
    setVoiceState('failed');
  }
}

/** 手动点播时正在响的那个音频；新的一句先掐掉旧的，避免两句话叠在一起。 */
let manualAudio: HTMLAudioElement | null = null;

/** 手动点播对外暴露的阶段；`idle` = 没在放（含被打断），`failed` = 合成没成功。 */
export type SpeakPhase = 'idle' | 'loading' | 'playing' | 'failed';

/** 手动点播的世代号：新的点播会作废旧请求的阶段回调，避免旧回调清掉新状态。 */
let manualSeq = 0;

/**
 * 手动播报一句（对话面板的喇叭按钮用）。
 *
 * 与自动播报有两点不同：不看待播标记（用户点的就是这一句），也不受总开关限制——
 * 开关管的是「自动念不念」，用户主动点播是明确意图。音色仍取配置值。
 *
 * @param text - 要念的正文。
 * @param onPhase - 阶段回调：请求合成时 `loading`、音频就绪开始播时 `playing`、播完 `idle`、失败或超时 `failed`。
 */
export function speakText(text: string, onPhase?: (phase: SpeakPhase) => void): void {
  if (!text) return;
  void playManual(text, onPhase);
}

/** 请求合成并播放手动点播；失败静默，不打断面板交互。 */
async function playManual(text: string, onPhase?: (phase: SpeakPhase) => void): Promise<void> {
  const token = ++manualSeq;
  await loadConfigOnce();
  if (manualAudio) {
    manualAudio.pause();
    manualAudio = null;
  }
  if (token !== manualSeq) return; // 等配置期间又被点了一次：这次直接让位
  onPhase?.('loading');
  try {
    const response = await fetch(voiceBase + '/voice/speak', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, ...(voiceName ? { voice: voiceName } : {}) }),
      signal: speakSignal(),
    });
    if (token !== manualSeq) return;
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('audio')) {
      onPhase?.('failed');
      return;
    }
    const objectUrl = URL.createObjectURL(await response.blob());
    if (token !== manualSeq) return;
    const audio = new Audio(objectUrl);
    audio.volume = voiceVolume;
    audio.onended = () => {
      URL.revokeObjectURL(objectUrl);
      if (manualAudio === audio) {
        manualAudio = null;
        onPhase?.('idle');
      }
    };
    audio.onerror = () => URL.revokeObjectURL(objectUrl);
    manualAudio = audio;
    onPhase?.('playing');
    await audio.play();
  } catch {
    /* 含超时：面板里还有文字，不弹错误打断阅读，只把按钮换成失败态 */
    if (token === manualSeq) onPhase?.('failed');
  }
}
