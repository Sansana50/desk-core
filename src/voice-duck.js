// =========================================================================
// Desk Core · PC 媒体自动暂避状态机 (src/voice-duck.js)
// 关键保障：
//   1. 严格串行化 begin / end 操作队列，杜绝并发竞态导致“暂停后永远不恢复”
//   2. 取消令牌：若 begin 仍在等待 PC 响应期间收到 end/cancel，立即撤销或自动回补恢复
//   3. Windows SMTC 状态回传延迟补偿：恢复前支持短重试确认暂停态，既防漏恢复也防误把在播音乐按停
//   4. 显式暂停解绑 (disarm)：当用户语音明确说“暂停音乐”时解除自动恢复，绝不反向恢复播放
// =========================================================================

'use strict';

function defaultDelay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createVoiceDuckController({
  isEnabled,
  isPcOnline,
  getCachedMedia,
  getLastSeenAt = () => 0,
  fetchFreshStatus,
  sendPlayPause,
  delay = defaultDelay,
  nowFn = () => Date.now(),
  safetyTimeoutMs = 65000,
  settleWaitMs = 950,
  retryWaitMs = 550
}) {
  const state = {
    active: false,
    startedAt: 0,
    safetyTimer: null,
    epoch: 0,
    pendingEndEpoch: 0
  };

  let opQueue = Promise.resolve();

  function enqueue(fn) {
    const next = opQueue.then(fn, fn);
    opQueue = next.catch(() => {});
    return next;
  }

  function clearSafetyTimer() {
    if (state.safetyTimer) {
      clearTimeout(state.safetyTimer);
      state.safetyTimer = null;
    }
  }

  function isActive() {
    return state.active;
  }

  /**
   * 当用户明确发出「暂停音乐 / 继续播放」语音指令时解除暂避状态，防止退出时反向切换
   */
  function disarm() {
    state.epoch += 1;
    state.active = false;
    state.startedAt = 0;
    clearSafetyTimer();
  }

  async function beginInternal(myEpoch) {
    if (!isEnabled()) {
      return { ok: true, ducked: false, reason: 'disabled' };
    }
    if (!isPcOnline()) {
      return { ok: true, ducked: false, reason: 'pc-offline' };
    }
    if (state.pendingEndEpoch >= myEpoch) {
      return { ok: true, ducked: false, reason: 'canceled-before-begin' };
    }
    if (state.active) {
      return { ok: true, ducked: true, already: true };
    }

    try {
      let media = getCachedMedia ? getCachedMedia() : null;
      if (!media || (nowFn() - getLastSeenAt()) > 1800) {
        const fresh = await fetchFreshStatus(850);
        if (fresh && fresh.media) media = fresh.media;
      }
      if (state.pendingEndEpoch >= myEpoch) {
        return { ok: true, ducked: false, reason: 'canceled-before-pause' };
      }
      if (media && media.active && media.playing) {
        const r = await sendPlayPause(1500);
        if (r && r.ok) {
          state.active = true;
          state.startedAt = nowFn();
          clearSafetyTimer();
          if (safetyTimeoutMs > 0) {
            state.safetyTimer = setTimeout(() => {
              state.active = false;
              state.safetyTimer = null;
            }, safetyTimeoutMs);
            if (typeof state.safetyTimer.unref === 'function') state.safetyTimer.unref();
          }
          return { ok: true, ducked: true, title: media.title || '' };
        }
      }
    } catch (_) {}
    return { ok: true, ducked: false, reason: 'not-playing' };
  }

  async function endInternal(reason) {
    if (!state.active) {
      return { ok: true, restored: false, reason };
    }
    const elapsed = nowFn() - state.startedAt;
    state.active = false;
    state.startedAt = 0;
    clearSafetyTimer();

    if (!isPcOnline()) {
      return { ok: true, restored: false, reason: 'pc-offline' };
    }

    try {
      // 若唤醒后极短时间内结束，先等 Windows SMTC 把暂停状态同步回 Desk Hub
      if (elapsed < settleWaitMs) {
        await delay(Math.max(200, settleWaitMs - elapsed));
      }

      // 最多做 2 次状态确认：如果第一次因为 Desk Hub 轮询间隔仍返回旧的 playing=true，稍等再核一次
      for (let attempt = 0; attempt < 2; attempt++) {
        const fresh = await fetchFreshStatus(1100);
        const media = (fresh && fresh.media) || (getCachedMedia ? getCachedMedia() : null);
        if (media && media.active && !media.playing) {
          const r = await sendPlayPause(1500);
          return { ok: !!(r && r.ok), restored: !!(r && r.ok), reason };
        }
        if (attempt === 0 && media && media.active && media.playing && retryWaitMs > 0) {
          await delay(retryWaitMs);
        } else {
          break;
        }
      }
    } catch (_) {}
    return { ok: true, restored: false, reason };
  }

  function begin() {
    state.epoch += 1;
    const myEpoch = state.epoch;
    return enqueue(() => beginInternal(myEpoch));
  }

  function end(reason = 'done') {
    state.pendingEndEpoch = state.epoch;
    return enqueue(() => endInternal(reason));
  }

  return {
    begin,
    end,
    disarm,
    isActive
  };
}

module.exports = {
  createVoiceDuckController
};
