/**
 * 端侧语音播报（src/shared/voice.ts）的判定行为测试：这一句到底该不该念。
 *
 * 七条契约：
 *   1. 只有叶子点名本端才念——`voiceTo` 缺省或是另一端，都只弹气泡；
 *   2. 点名了还要总开关开着，否则一样静音；
 *   3. 网页端页面不可见时不念（没人在看就不出声）；
 *   4. 合成失败落到 `failed`，界面留一个静音喇叭而不是什么都没有；
 *   5. 超长正文只念开头一段（气泡仍显示全文）；
 *   6. 每句都报一次 `start` 与一次 `end`，气泡靠它决定何时收起；
 *   7. 宿主说要静音（剪映在运行）就不合成、不报事件，气泡按平时的时长显示。
 *
 * 播放本身（Audio / blob）在浏览器里才有意义，这里只钉住「有没有发合成请求」与状态。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  VOICE_SPEECH_MAX_CHARS,
  getVoiceState,
  isVoiceEnabled,
  playSayVoice,
  setVoiceEnabled,
  speakAlert,
  stopAlertSpeech,
  setSurface,
  setVoiceConfig,
  speechSlice,
  subscribeVoiceUtterance,
  type VoiceUtteranceEvent,
} from './voice.ts';

/** 假的合成端点：记录每次请求，响应默认是一个假音频；`ok: false` 模拟宿主返回失败。 */
function stubFetch(options: { ok?: boolean; quiet?: boolean | 'down' } = {}): {
  calls: Array<{ text: string }>;
  restore: () => void;
} {
  const ok = options.ok ?? true;
  const calls: Array<{ text: string }> = [];
  const previous = globalThis.fetch;
  (globalThis as { fetch: unknown }).fetch = async (url: string, init?: { body?: string }) => {
    if (url.endsWith('/voice/quiet')) {
      if (options.quiet === 'down') throw new Error('bridge down');
      return { ok: true, json: async () => ({ ok: true, quiet: options.quiet === true }) };
    }
    calls.push({ text: String((JSON.parse(init?.body ?? '{}') as { text?: unknown }).text ?? '') });
    return {
      ok,
      headers: { get: () => (ok ? 'audio/mpeg' : 'application/json') },
      blob: async () => ({ size: 1 }),
    };
  };
  return {
    calls,
    restore: () => {
      (globalThis as { fetch: unknown }).fetch = previous;
    },
  };
}

/**
 * 补上浏览器才有的两个对象：音频元素与 blob 地址。
 *
 * @param sink - 可选：每段音频开始播放时把它的 `volume` 记进来，用来断言音量。
 * @returns 还原函数。
 */
function stubBrowser(sink?: { volumes: number[] }, autoEnd = true): () => void {
  const previousAudio = (globalThis as { Audio?: unknown }).Audio;
  const previousCreate = URL.createObjectURL;
  const previousRevoke = URL.revokeObjectURL;
  (globalThis as { Audio?: unknown }).Audio = class {
    onended?: () => void;
    /** 与真实 Audio 同名的音量字段：被测代码写它，这里在 play 时取出。 */
    volume = 1;
    play(): Promise<void> {
      sink?.volumes.push(this.volume);
      if (autoEnd) queueMicrotask(() => this.onended?.());
      return Promise.resolve();
    }
  };
  URL.createObjectURL = () => 'blob:dsh-pet-test';
  URL.revokeObjectURL = () => undefined;
  return () => {
    (globalThis as { Audio?: unknown }).Audio = previousAudio;
    URL.createObjectURL = previousCreate;
    URL.revokeObjectURL = previousRevoke;
  };
}

/** 让排在后面的异步旁路跑完（播放是 void 出去的，不 await）。 */
async function flush(): Promise<void> {
  for (let round = 0; round < 20; round++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('playSayVoice —— 这一句该不该念', () => {
  test('叶子没点名（voiceTo 缺省）→ 不发请求，气泡照旧', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('web');
      setVoiceConfig('', true);
      playSayVoice({ text: '随便一句' });
      await flush();
      assert.equal(fetchStub.calls.length, 0, '没人点名就不该合成，更不该出声');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('叶子点名另一端 → 本端不发请求', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('web');
      setVoiceConfig('', true);
      playSayVoice({ text: '这一句归桌面端', voiceTo: 'desktop' });
      await flush();
      assert.equal(fetchStub.calls.length, 0, '两端不重复播报靠的就是这一条');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('点名本端 + 总开关开 → 发一次合成请求，正文原样', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      playSayVoice({ text: '该喝水了', voiceTo: 'desktop' });
      await flush();
      assert.deepEqual(fetchStub.calls, [{ text: '该喝水了' }]);
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('点名本端但总开关关 → 不发请求', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('desktop');
      setVoiceConfig('', false);
      playSayVoice({ text: '关了就别念', voiceTo: 'desktop' });
      await flush();
      assert.equal(fetchStub.calls.length, 0, '总开关是最后一道门');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('网页端页面不可见 → 不发请求（桌面端不看可见性）', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    const previousDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = { hidden: true };
    try {
      setSurface('web');
      setVoiceConfig('', true);
      playSayVoice({ text: '后台标签页', voiceTo: 'web' });
      await flush();
      assert.equal(fetchStub.calls.length, 0, '没人在看的页面不该出声');

      // 同一台机器上桌面端不受影响：它没有 document.hidden 这一说
      setSurface('desktop');
      playSayVoice({ text: '桌面端照念', voiceTo: 'desktop' });
      await flush();
      assert.deepEqual(fetchStub.calls, [{ text: '桌面端照念' }]);
    } finally {
      (globalThis as { document?: unknown }).document = previousDocument;
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('合成失败 → 状态落到 failed（留一个静音喇叭，而不是干脆没图标）', async () => {
    const fetchStub = stubFetch({ ok: false });
    const restoreBrowser = stubBrowser();
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      playSayVoice({ text: '这句合成不出来', voiceTo: 'desktop' });
      await flush();
      assert.equal(fetchStub.calls.length, 1, '该请求的合成请求照发');
      assert.equal(getVoiceState(), 'failed', '失败要看得见，不能静默回 idle');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });
});

describe('speechSlice —— 念的部分只取开头一段', () => {
  test('够短就原样返回', () => {
    assert.equal(speechSlice('该喝水了'), '该喝水了');
  });

  test('超长且没有句读：硬切到上限', () => {
    const text = '啊'.repeat(VOICE_SPEECH_MAX_CHARS + 40);
    assert.equal(speechSlice(text).length, VOICE_SPEECH_MAX_CHARS);
  });

  test('超长但有句读：截在最后一个句读上，不念半句话', () => {
    const text = '第一句话在这里。'.repeat(10);
    const sliced = speechSlice(text);
    assert.ok(sliced.length <= VOICE_SPEECH_MAX_CHARS, `截断后不能超上限，实得 ${sliced.length}`);
    assert.ok(sliced.endsWith('。'), '截在句号上才不像被掐断');
  });

  test('句读太靠前：宁可直接硬切，也不只念出半句', () => {
    const text = '。' + '啊'.repeat(VOICE_SPEECH_MAX_CHARS + 40);
    assert.equal(speechSlice(text).length, VOICE_SPEECH_MAX_CHARS);
  });
});

describe('播放事件 —— 气泡靠它决定何时收起', () => {
  test('play 已成功时气泡继续等，直到真实结束或音频报错才释放一次', async () => {
    const fetchStub = stubFetch();
    const restore = stubBrowser();
    const events: string[] = [];
    const off = subscribeVoiceUtterance((event) => events.push(event.kind));
    let finish!: () => void;
    let fail!: () => void;
    (globalThis as { Audio: unknown }).Audio = class {
      onended!: () => void;
      onerror!: () => void;
      async play() {
        finish = this.onended;
        fail = this.onerror;
      }
    };
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      for (const end of ['onended', 'onerror'] as const) {
        events.length = 0;
        playSayVoice({ text: '长语音', voiceTo: 'desktop' });
        await flush();
        assert.deepEqual(events, ['start']);
        if (end === 'onended') finish();
        else fail();
        finish();
        await flush();
        assert.deepEqual(events, ['start', 'end']);
        if (end === 'onerror') assert.equal(getVoiceState(), 'failed');
      }
    } finally {
      off();
      restore();
      fetchStub.restore();
    }
  });

  test('念一句：报一次 start、一次 end，正文是气泡原文而不是截断文本', async () => {
    const events: VoiceUtteranceEvent[] = [];
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    const off = subscribeVoiceUtterance((event) => events.push(event));
    try {
      const text = '很长的一句话。'.repeat(20);
      setSurface('desktop');
      setVoiceConfig('', true);
      playSayVoice({ text, voiceTo: 'desktop' });
      await flush();
      assert.deepEqual(
        events.map((event) => event.kind),
        ['start', 'end'],
      );
      assert.equal(events[0].text, text, '事件带原文：气泡要按它认句');
      assert.equal(events[0].seq, events[1].seq, '成对的同一句必须同序号');
    } finally {
      off();
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('合成失败也报 end：气泡不能因为失败就永远挂着', async () => {
    const events: VoiceUtteranceEvent[] = [];
    const fetchStub = stubFetch({ ok: false });
    const restoreBrowser = stubBrowser();
    const off = subscribeVoiceUtterance((event) => events.push(event));
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      playSayVoice({ text: '这句合成不出来', voiceTo: 'desktop' });
      await flush();
      assert.deepEqual(
        events.map((event) => event.kind),
        ['start', 'end'],
      );
    } finally {
      off();
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('不该念的句子不报任何事件：没语音就别拖长气泡', async () => {
    const events: VoiceUtteranceEvent[] = [];
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    const off = subscribeVoiceUtterance((event) => events.push(event));
    try {
      setSurface('web');
      setVoiceConfig('', false);
      playSayVoice({ text: '关了就别念', voiceTo: 'web' });
      await flush();
      assert.equal(events.length, 0);
    } finally {
      off();
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('退订之后不再收到事件', async () => {
    const events: VoiceUtteranceEvent[] = [];
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    const off = subscribeVoiceUtterance((event) => events.push(event));
    off();
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      playSayVoice({ text: '没人听了', voiceTo: 'desktop' });
      await flush();
      assert.equal(events.length, 0);
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });
});

describe('宿主要求静音（剪映在运行）', () => {
  test('推送与待办都不合成、不报事件，状态留在 idle；恢复后不补念旧的', async () => {
    const events: VoiceUtteranceEvent[] = [];
    const options = { quiet: true };
    const fetchStub = stubFetch(options);
    const restoreBrowser = stubBrowser();
    const off = subscribeVoiceUtterance((event) => events.push(event));
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，虎妞说：晚饭好了', 'muted-1');
      playSayVoice({ text: '该喝水了', voiceTo: 'desktop' });
      await flush();
      assert.equal(fetchStub.calls.length, 0, '静音时不该去合成');
      assert.equal(events.length, 0, '没有朗读事件，气泡才会按平时的时长显示');
      assert.equal(getVoiceState(), 'idle', '主动静音不是合成失败，不挂失败角标');
      options.quiet = false;
      speakAlert('老大，新的一条', 'after-1');
      await flush();
      assert.deepEqual(fetchStub.calls, [{ text: '老大，新的一条' }]);
    } finally {
      off();
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('问不到宿主：照常念，不把提醒吞掉', async () => {
    const fetchStub = stubFetch({ quiet: 'down' });
    const restoreBrowser = stubBrowser();
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，照念', 'down-1');
      await flush();
      assert.equal(fetchStub.calls.length, 1);
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });
});

describe('setVoiceConfig —— 音量系数', () => {
  test('0.35 原样落到播放：audio.volume 就是 0.35', async () => {
    const sink = { volumes: [] as number[] };
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser(sink);
    try {
      setSurface('web');
      setVoiceConfig('', true, 0.35);
      playSayVoice({ text: '小声说', voiceTo: 'web' });
      await flush();
      assert.deepEqual(sink.volumes, [0.35], '音量要落到真正播放的那段音频上');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('越界与脏值收敛到 0–1：2 → 1、-1 → 0、非数值 → 1', async () => {
    const sink = { volumes: [] as number[] };
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser(sink);
    try {
      setSurface('web');
      const cases: ReadonlyArray<readonly [unknown, number]> = [
        [2, 1],
        [-1, 0],
        ['不是数字', 1],
        [0, 0],
      ];
      for (const [input, wanted] of cases) {
        setVoiceConfig('', true, input);
        playSayVoice({ text: '说一句', voiceTo: 'web' });
        await flush();
        assert.equal(sink.volumes[sink.volumes.length - 1], wanted, `音量 ${String(input)} 应收敛到 ${wanted}`);
      }
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });
});

describe('speakAlert —— 推送气泡跟「语音播报」总开关走', () => {
  test('桌面端 + 开关开 → 念一次；右键关掉后不再念', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，虎妞说：晚饭好了');
      await flush();
      assert.deepEqual(fetchStub.calls, [{ text: '老大，虎妞说：晚饭好了' }]);
      setVoiceEnabled(false);
      assert.equal(isVoiceEnabled(), false);
      speakAlert('老大，Hermes 需要你确认');
      await flush();
      assert.equal(fetchStub.calls.length, 1, '关掉朗读后推送只弹气泡');
      setVoiceEnabled(true);
      assert.equal(isVoiceEnabled(), true);
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('点「知道了」：正在播的这一条立即暂停，别的提醒照播', async () => {
    const fetchStub = stubFetch();
    const sink = { volumes: [] as number[] };
    const restoreBrowser = stubBrowser(sink, false);
    const paused: string[] = [];
    const AudioStub = (globalThis as { Audio: new (src: string) => object }).Audio;
    let counter = 0;
    (globalThis as { Audio: unknown }).Audio = class extends (AudioStub as new () => { play(): Promise<void> }) {
      readonly tag = `a${++counter}`;
      pause(): void {
        paused.push(this.tag);
      }
    };
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，第一条', 'alert-1');
      speakAlert('老大，第二条', 'alert-2');
      await flush();
      assert.equal(sink.volumes.length, 2, '两条都已开始播放');
      stopAlertSpeech('alert-1');
      assert.deepEqual(paused, ['a1'], '只停被确认的那一条');
      stopAlertSpeech('alert-1');
      assert.deepEqual(paused, ['a1'], '重复确认不再重复操作');
      stopAlertSpeech('alert-2');
      await flush();
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('play() 被拒且没有 onerror：也要释放音频，不留在途条目', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    const revoked: string[] = [];
    const paused: number[] = [];
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
    };
    (globalThis as { Audio: unknown }).Audio = class {
      volume = 1;
      play(): Promise<void> {
        return Promise.reject(new Error('NotAllowedError'));
      }
      pause(): void {
        paused.push(1);
      }
    };
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，播不出来', 'alert-rejected');
      await flush();
      assert.deepEqual(revoked, ['blob:dsh-pet-test'], 'blob 要释放');
      assert.equal(getVoiceState(), 'failed');
      stopAlertSpeech('alert-rejected');
      assert.equal(paused.length, 0, '条目已移出，确认时无事可做');
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });

  test('合成还没回来就点「知道了」：请求被中止，音频不再播放', async () => {
    const sink = { volumes: [] as number[] };
    const restoreBrowser = stubBrowser(sink);
    const previous = globalThis.fetch;
    let aborted = false;
    (globalThis as { fetch: unknown }).fetch = (url: string, init?: { signal?: AbortSignal }) =>
      url.endsWith('/voice/quiet')
        ? Promise.resolve({ json: async () => ({ ok: true, quiet: false }) })
        : new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          });
    try {
      setSurface('desktop');
      setVoiceConfig('', true);
      speakAlert('老大，慢慢合成', 'alert-slow');
      await flush();
      stopAlertSpeech('alert-slow');
      await flush();
      assert.equal(aborted, true, '合成请求要被中止');
      assert.equal(sink.volumes.length, 0, '不能再出声');
      assert.equal(getVoiceState(), 'idle', '被用户停掉不算失败');
    } finally {
      (globalThis as { fetch: unknown }).fetch = previous;
      restoreBrowser();
    }
  });

  test('网页端不念推送（避免两端叠声）', async () => {
    const fetchStub = stubFetch();
    const restoreBrowser = stubBrowser();
    try {
      setSurface('web');
      setVoiceConfig('', true);
      speakAlert('老大，Windows 计划任务失败 · memwatch');
      await flush();
      assert.equal(fetchStub.calls.length, 0);
    } finally {
      restoreBrowser();
      fetchStub.restore();
    }
  });
});
