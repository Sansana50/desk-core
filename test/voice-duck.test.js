'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createVoiceDuckController } = require('../src/voice-duck');

test('关闭 autoDuckPcMedia 或电脑未播放时绝不发送媒体切换指令', async () => {
  let toggles = 0;
  const ctrlDisabled = createVoiceDuckController({
    isEnabled: () => false,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing: true, title: 'Song' }),
    getLastSeenAt: () => Date.now(),
    fetchFreshStatus: async () => ({ media: { active: true, playing: true } }),
    sendPlayPause: async () => { toggles++; return { ok: true }; },
    delay: async () => {}
  });

  const r1 = await ctrlDisabled.begin();
  assert.equal(r1.ducked, false);
  assert.equal(r1.reason, 'disabled');
  assert.equal(toggles, 0);

  const ctrlIdle = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing: false }),
    getLastSeenAt: () => Date.now(),
    fetchFreshStatus: async () => ({ media: { active: true, playing: false } }),
    sendPlayPause: async () => { toggles++; return { ok: true }; },
    delay: async () => {}
  });
  const r2 = await ctrlIdle.begin();
  assert.equal(r2.ducked, false);
  assert.equal(toggles, 0);
});

test('正常流程：唤醒暂停播放中音乐，结束后确认暂停态并自动恢复', async () => {
  let playing = true;
  let toggles = 0;
  let clock = 10_000;

  const ctrl = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing, title: '雨爱' }),
    getLastSeenAt: () => clock,
    fetchFreshStatus: async () => ({ media: { active: true, playing } }),
    sendPlayPause: async () => {
      toggles++;
      playing = !playing;
      return { ok: true };
    },
    delay: async (ms) => { clock += ms; },
    nowFn: () => clock
  });

  const b = await ctrl.begin();
  assert.equal(b.ducked, true);
  assert.equal(playing, false);
  assert.equal(ctrl.isActive(), true);

  clock += 2000;
  const e = await ctrl.end('done');
  assert.equal(e.restored, true);
  assert.equal(playing, true);
  assert.equal(ctrl.isActive(), false);
  assert.equal(toggles, 2);
});

test('防竞态回归：begin 尚未完成时立刻触发 end，音乐绝不会被卡在暂停状态', async () => {
  let playing = true;
  let toggles = 0;
  let releaseBeginFetch;
  const beginFetchGate = new Promise(resolve => { releaseBeginFetch = resolve; });

  const ctrl = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => null,
    getLastSeenAt: () => 0,
    fetchFreshStatus: async () => {
      await beginFetchGate;
      return { media: { active: true, playing } };
    },
    sendPlayPause: async () => {
      toggles++;
      playing = !playing;
      return { ok: true };
    },
    delay: async () => {}
  });

  const pBegin = ctrl.begin();
  const pEnd = ctrl.end('early-exit');
  releaseBeginFetch();

  const [rb, re] = await Promise.all([pBegin, pEnd]);
  assert.equal(rb.ducked, false);
  assert.equal(re.restored, false);
  assert.equal(playing, true);
  assert.equal(toggles, 0);
});

test('SMTC 回传延迟补偿：首次查询仍返回旧 playing=true，短重试后成功恢复播放', async () => {
  let playing = true;
  let freshCalls = 0;
  let clock = 50_000;

  const ctrl = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing: true, title: 'Bilibili' }),
    getLastSeenAt: () => clock,
    fetchFreshStatus: async () => {
      freshCalls++;
      // 模拟 Windows media-watcher 首次仍返回缓存的 playing=true，第二次刷新为 false
      return { media: { active: true, playing: freshCalls === 1 ? true : playing } };
    },
    sendPlayPause: async () => {
      playing = !playing;
      return { ok: true };
    },
    delay: async (ms) => { clock += ms; },
    nowFn: () => clock,
    settleWaitMs: 300,
    retryWaitMs: 200
  });

  const b = await ctrl.begin();
  assert.equal(b.ducked, true);
  assert.equal(playing, false);

  const e = await ctrl.end('voice-done');
  assert.equal(e.restored, true);
  assert.equal(playing, true);
  assert.equal(freshCalls, 2);
});

test('用户语音明确要求「暂停音乐」后调用 disarm，结束对话不会反向恢复播放', async () => {
  let playing = true;
  let toggles = 0;

  const ctrl = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing }),
    getLastSeenAt: () => Date.now(),
    fetchFreshStatus: async () => ({ media: { active: true, playing } }),
    sendPlayPause: async () => {
      toggles++;
      playing = !playing;
      return { ok: true };
    },
    delay: async () => {}
  });

  await ctrl.begin();
  assert.equal(playing, false);
  ctrl.disarm();
  const e = await ctrl.end('done');
  assert.equal(e.restored, false);
  assert.equal(playing, false);
  assert.equal(toggles, 1);
});

test('用户中途手动恢复了播放，end 二次校验不会误把在播音乐重新按暂停', async () => {
  let playing = true;
  let toggles = 0;

  const ctrl = createVoiceDuckController({
    isEnabled: () => true,
    isPcOnline: () => true,
    getCachedMedia: () => ({ active: true, playing }),
    getLastSeenAt: () => Date.now(),
    fetchFreshStatus: async () => ({ media: { active: true, playing } }),
    sendPlayPause: async () => {
      toggles++;
      playing = !playing;
      return { ok: true };
    },
    delay: async () => {},
    settleWaitMs: 0,
    retryWaitMs: 0
  });

  await ctrl.begin();
  assert.equal(playing, false);
  // 模拟用户自己在电脑上点了继续播放
  playing = true;

  const e = await ctrl.end('done');
  assert.equal(e.restored, false);
  assert.equal(playing, true);
  assert.equal(toggles, 1);
});
