import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const sprite = readFileSync(new URL('../../runtime/electron-helper/sprite.js', import.meta.url), 'utf8');

function fixture(
  base: string,
  enabled: boolean | undefined = true,
  failure?: 'construct' | 'play' | 'reject',
  quiet = false,
) {
  let now = 1000;
  const sounds: Array<{ url: string; plays: number; currentTime: number; volume: number }> = [];
  let hang = false;
  const config: { clickSoundEnabled: boolean | undefined } = { clickSoundEnabled: enabled };
  const controls = runInNewContext(sprite + '\n({ play: playClickSound })', {
    BASE: base,
    ORIGIN: 'http://127.0.0.1:3080',
    config,
    navigator: { platform: 'Win32' },
    Date: { now: () => now },
    S: { isQuietNow: () => (hang ? new Promise(() => {}) : Promise.resolve(quiet)) },
    Audio: class {
      url: string;
      plays = 0;
      currentTime = 10;
      volume = 1;
      constructor(url: string) {
        this.url = url;
        if (failure === 'construct') throw new Error('audio unavailable');
        sounds.push(this);
      }
      play() {
        this.plays++;
        if (failure === 'play') throw new Error('play unavailable');
        return failure === 'reject' ? Promise.reject(new Error('autoplay rejected')) : Promise.resolve();
      }
    },
  }) as { play(): void };
  return {
    ...controls,
    sounds,
    config,
    setQuiet: (next: boolean, slow = false) => {
      quiet = next;
      hang = slow;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

test('desktop click sound uses the bridge asset channel in bridge mode', async () => {
  const audio = fixture('dsh-pet-bridge://dsh-pet/dsh-pet-7340');
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].url, 'dsh-pet-bridge://dsh-pet/dsh-pet-7340/sound/click-duck.wav');
});

test('desktop click sound retains direct HTTP in legacy mode', async () => {
  const audio = fixture('http://127.0.0.1:3080/dsh-pet-7340');
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].url, 'http://127.0.0.1:3080/dsh-pet-7340/sound/click-duck.wav');
});

test('disabled or absent click-sound settings never create an audio request', async () => {
  const audio = fixture('dsh-pet-bridge://dsh-pet/dsh-pet-7340', false);
  audio.play();
  await setImmediate();
  audio.config.clickSoundEnabled = undefined;
  audio.advance(100);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds.length, 0);
});

test('click sound reuses its audio element and throttles rapid clicks', async () => {
  const audio = fixture('dsh-pet-bridge://dsh-pet/dsh-pet-7340');
  audio.play();
  await setImmediate();
  audio.advance(99);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].plays, 1);
  audio.advance(1);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds.length, 1);
  assert.equal(audio.sounds[0].plays, 2);
  assert.equal(audio.sounds[0].currentTime, 0);
  assert.equal(audio.sounds[0].volume, 0.5);
});

for (const failure of ['construct', 'play', 'reject'] as const) {
  test(`audio ${failure} failures do not escape the click handler`, async () => {
    const audio = fixture('dsh-pet-bridge://dsh-pet/dsh-pet-7340', true, failure);
    assert.doesNotThrow(audio.play);
    await setImmediate();
  });
}

test('click sound stays silent while the host reports quiet (editor running)', async () => {
  const base = 'dsh-pet-bridge://dsh-pet/dsh-pet-7340';
  const muted = fixture(base, true, undefined, true);
  muted.play();
  await setImmediate();
  assert.equal(muted.sounds.length, 0);
});

test('a slow host check cannot replay a stale unmuted answer after the 3s quiet cache expires', async () => {
  const audio = fixture('dsh-pet-bridge://dsh-pet/dsh-pet-7340');
  audio.play();
  await setImmediate();
  audio.setQuiet(false, true);
  audio.advance(5_000);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].plays, 1, 'wait for the host instead of playing before a slow check returns');
  audio.setQuiet(true);
  audio.advance(3_001);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].plays, 1, 'the first click after the editor opens stays quiet');
  audio.setQuiet(false);
  audio.advance(3_001);
  audio.play();
  await setImmediate();
  assert.equal(audio.sounds[0].plays, 2, 'the first click after the editor closes is audible');
});
