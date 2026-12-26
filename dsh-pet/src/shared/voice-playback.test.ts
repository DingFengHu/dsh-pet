/** 用内存音频模拟浏览器，验证端侧取消、错误和资源归还。 */
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { getVoiceState, setSurface, setVoiceConfig, speakAlert, speakText, stopAlertSpeech } from './voice.ts';

function browser(t: TestContext, failure?: 'constructor' | 'play') {
  const original = globalThis.Audio;
  const created: string[] = [];
  const revoked: string[] = [];
  const clips: Clip[] = [];
  class Clip {
    volume = 1;
    paused = false;
    onended?: () => void;
    onerror?: () => void;
    constructor() {
      if (failure === 'constructor') throw new Error('unavailable');
    }
    async play() {
      if (failure === 'play') throw new Error('not allowed');
      clips.push(this);
    }
    pause() {
      this.paused = true;
    }
  }
  globalThis.Audio = Clip as unknown as typeof Audio;
  t.after(() => {
    globalThis.Audio = original;
  });
  t.mock.method(URL, 'createObjectURL', () => {
    const url = 'blob:mock-' + created.length;
    created.push(url);
    return url;
  });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => revoked.push(url));
  const requests: AbortSignal[] = [];
  let finish!: () => void;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/voice/quiet')) return Response.json({ quiet: false });
    requests.push(init.signal!);
    const response = new Response('mock', { headers: { 'content-type': 'audio/mpeg' } });
    if (JSON.parse(String(init.body)).text === 'slow')
      response.blob = () =>
        new Promise((resolve) => {
          finish = () => resolve(new Blob(['mock']));
        });
    return response;
  });
  setVoiceConfig('', false, 0.35);
  return { created, revoked, clips, requests, finishBlob: () => finish() };
}

test('手动点播切换时立即暂停并释放旧音频，新句播完才回到 idle', async (t) => {
  const { created, revoked, clips } = browser(t);
  const phases: string[] = [];
  speakText('first', (phase) => phases.push(phase));
  await flush();
  assert.equal(clips[0].volume, 0.35, '手动点播保留音量，不受自动播报开关限制');
  speakText('second', (phase) => phases.push(phase));
  await flush();
  assert.equal(clips[0].paused, true);
  assert.deepEqual(revoked, [created[0]]);
  clips[0].onended?.();
  assert.deepEqual(phases, ['loading', 'playing', 'loading', 'playing']);
  clips[1].onended?.();
  await flush();
  assert.deepEqual(phases, ['loading', 'playing', 'loading', 'playing', 'idle']);
  assert.deepEqual(revoked, created);
});

test('读取音频时被新点播取代，迟到的结果不再分配 URL、不再播放或通知', async (t) => {
  const { requests, finishBlob, clips, created, revoked } = browser(t);
  const phases: string[] = [];
  speakText('slow', (phase) => phases.push(phase));
  await flush();
  speakText('next');
  await flush();
  finishBlob();
  await flush();
  assert.equal(requests[0].aborted, true);
  assert.equal(created.length, 1);
  assert.equal(clips.length, 1);
  assert.deepEqual(phases, ['loading']);
  clips[0].onended?.();
  await flush();
  assert.deepEqual(revoked, created);
});

test('合成超时只管合成，已经开始的长语音继续等到播完', async (t) => {
  const { clips, created, revoked } = browser(t);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const phases: string[] = [];
  speakText('long', (phase) => phases.push(phase));
  await flush();
  timeout.abort();
  await flush();
  assert.equal(clips[0].paused, false);
  assert.deepEqual(revoked, []);
  clips[0].onended?.();
  await flush();
  assert.deepEqual(phases, ['loading', 'playing', 'idle']);
  assert.deepEqual(revoked, created);
});

for (const failure of ['constructor', 'play', 'onerror'] as const) {
  test('手动点播出错时报告 failed 并且仅释放一次：' + failure, async (t) => {
    const { created, revoked, clips } = browser(t, failure === 'onerror' ? undefined : failure);
    const phases: string[] = [];
    speakText('test', (phase) => phases.push(phase));
    await flush();
    if (failure === 'onerror') {
      clips[0].onerror?.();
      clips[0].onended?.();
      await flush();
    }
    assert.deepEqual(phases, failure === 'constructor' ? ['loading', 'failed'] : ['loading', 'playing', 'failed']);
    assert.equal(created.length, 1);
    assert.deepEqual(revoked, created);
  });
}

test('被取消提醒的旧音频迟到，不能清掉新提醒的 ready 状态', async (t) => {
  const { finishBlob, clips, created, revoked } = browser(t);
  setSurface('desktop');
  setVoiceConfig('', true);
  speakAlert('slow', 'old');
  await flush();
  stopAlertSpeech('old');
  speakAlert('next', 'new');
  await flush();
  finishBlob();
  await flush();
  assert.equal(clips.length, 1);
  assert.equal(getVoiceState(), 'ready');
  stopAlertSpeech('new');
  await flush();
  assert.deepEqual(revoked, created);
});
