/**
 * 一次语音请求和播放的生命周期。自动朗读和手动点播共用，调用方决定何时播、何时取消。
 * @module dsh-pet/src/shared/voice-playback
 */

/** 比宿主的合成上限（28s）略长。只限合成与读取，不能截断已在播放的长语音。 */
const SPEAK_TIMEOUT_MS = 30_000;

/** 取合成音频。取消后即使底层请求迟到，也不继续读取或创建音频地址。 */
export async function requestSpeech(base: string, text: string, voice: string, signal?: AbortSignal): Promise<Blob> {
  const timeout = AbortSignal.timeout(SPEAK_TIMEOUT_MS);
  const request = signal ? AbortSignal.any([timeout, signal]) : timeout;
  request.throwIfAborted();
  const response = await fetch(base + '/voice/speak', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, ...(voice ? { voice } : {}) }),
    signal: request,
  });
  request.throwIfAborted();
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('audio'))
    throw new Error('voice synthesis failed');
  const blob = await response.blob();
  request.throwIfAborted();
  return blob;
}

/** play() 成功只代表开始播放。播完、出错或被停才结束，并且只释放一次音频地址。 */
export async function playSpeech(
  blob: Blob,
  volume: number,
  signal: AbortSignal | undefined,
  onReady: () => void,
): Promise<void> {
  signal?.throwIfAborted();
  const url = URL.createObjectURL(blob);
  try {
    const audio = new Audio(url);
    audio.volume = volume;
    let stop: () => void;
    await new Promise<void>((resolve, reject) => {
      stop = () => {
        audio.pause();
        resolve();
      };
      signal?.addEventListener('abort', stop, { once: true });
      audio.onended = () => resolve();
      audio.onerror = () => reject(new Error('audio playback failed'));
      onReady();
      // 通知订阅者时也可能同步切走这句。
      if (!signal?.aborted) void audio.play().catch(reject);
    }).finally(() => {
      signal?.removeEventListener('abort', stop);
      audio.onended = audio.onerror = null;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
