'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeSpeaker,
  checkActionPermission,
  sanitizeForSpeech,
  tryFastTrack,
  executeTaggedActions
} = require('../src/ai/actions');
const {
  MEMORY_TTL_MS,
  getActiveHistory,
  appendHistoryTurn,
  clearConversationMemory,
  getMemoryStats
} = require('../src/ai/memory');

function makeMockCtx(overrides = {}) {
  const executed = [];
  return {
    executed,
    getStatus: () => ({
      weather: { city: '杭州', text: '晴朗', tempC: 22, lowC: 15, highC: 25, humidity: 50 },
      core: { pcOnline: true, pcName: 'Test-PC' },
      uiConfig: {
        customActions: [
          { id: 'act-dev', label: '开发模式', type: 'webhook', target: 'http://127.0.0.1:9999/dev' }
        ]
      },
      host: { cpuPercent: 18, memPercent: 42, gpu: { name: 'RTX 5060', tempC: 46, utilPercent: 12 } }
    }),
    getNotifications: () => [
      { source: 'AI · 小七', title: '构建完成', body: '所有测试通过' }
    ],
    getReminders: () => [
      { id: 'rem-1', text: '拿外卖', triggerAt: Date.now() + 600_000 }
    ],
    executeAction: async (act) => {
      executed.push(act);
      return { ok: true, msg: 'ok' };
    },
    ...overrides
  };
}

test('Track 1 快车道覆盖高频控制、媒体、番茄钟、推送测试与提醒取消', async () => {
  const owner = normalizeSpeaker({ name: '主人', role: 'owner', score: 0.92, verified: true, enrolledCount: 1 });
  const ctx = makeMockCtx();

  const cases = [
    ['帮我开一下电脑', 'wol'],
    ['切歌', 'media-next'],
    ['暂停音乐', 'media-pause'],
    ['继续播放', 'media-resume'],
    ['大点声', 'vol-up'],
    ['开二十分钟番茄钟', 'pomo:20'],
    ['发个推送测试', 'test-notify'],
    ['帮我记一下明天下午交实验报告', 'memory:明天下午交实验报告'],
    ['取消拿外卖的提醒', 'remind-cancel:拿外卖']
  ];

  for (const [text, expectedAction] of cases) {
    ctx.executed.length = 0;
    const res = await tryFastTrack(text, ctx, owner, 'tiered');
    assert.ok(res && res.handled, `期望命中快车道: ${text}`);
    assert.equal(ctx.executed[0], expectedAction, `期望执行动作 ${expectedAction} (${text})`);
  }
});

test('Track 1 退出口令返回静默取消并清空记忆', async () => {
  clearConversationMemory();
  appendHistoryTurn('帮我记住数字42', '好的，记住了42', true);
  assert.equal(getMemoryStats().turns, 1);

  const ctx = makeMockCtx();
  const res = await tryFastTrack('算了', ctx, normalizeSpeaker(null), 'tiered');
  assert.ok(res && res.handled && res.canceled && res.silent);
  assert.equal(res.followUpEligible, false);
  assert.equal(getMemoryStats().turns, 0);
});

test('复合长句自动绕过快车道交给 Track 2 AI 处理', async () => {
  const ctx = makeMockCtx();
  const res = await tryFastTrack('帮我看一下今天天气怎么样并且顺便把台式机开机再放首歌', ctx, normalizeSpeaker(null), 'tiered');
  assert.equal(res, null);
});

test('声纹分级权限：tiered 拦截访客高危动作但放行普通查询与媒体', async () => {
  const guest = normalizeSpeaker({ name: '访客', role: 'guest', score: 0.25, verified: false, enrolledCount: 1 });
  const owner = normalizeSpeaker({ name: '主人', role: 'owner', score: 0.91, verified: true, enrolledCount: 1 });

  assert.equal(checkActionPermission('wol', guest, 'tiered').allowed, false);
  assert.equal(checkActionPermission('lock-pc', guest, 'tiered').allowed, false);
  assert.equal(checkActionPermission('clear-notify', guest, 'tiered').allowed, false);
  assert.equal(checkActionPermission('media-next', guest, 'tiered').allowed, true);
  assert.equal(checkActionPermission('wol', guest, 'identify').allowed, true);
  assert.equal(checkActionPermission('wol', owner, 'tiered').allowed, true);

  const ctx = makeMockCtx();
  const blocked = await tryFastTrack('帮我开电脑', ctx, guest, 'tiered');
  assert.equal(blocked.blocked, true);
  assert.equal(ctx.executed.length, 0);
});

test('Track 1 电脑网页启动、站内搜索、白名单工具与自定义快捷宏均受主人声纹保护', async () => {
  const owner = normalizeSpeaker({ name: '主人', role: 'owner', score: 0.93, verified: true, enrolledCount: 1 });
  const guest = normalizeSpeaker({ name: '访客', role: 'guest', score: 0.21, verified: false, enrolledCount: 1 });
  const ctx = makeMockCtx();

  const cases = [
    ['打开B站', 'open-url:https://www.bilibili.com'],
    ['帮我在电脑上打开哔哩哔哩', 'open-url:https://www.bilibili.com'],
    ['去B站搜一下周杰伦', 'open-url:https://search.bilibili.com/all?keyword=' + encodeURIComponent('周杰伦')],
    ['百度搜Node.js', 'open-url:https://www.baidu.com/s?wd=' + encodeURIComponent('Node.js')],
    ['打开计算器', 'launch-app:calc'],
    ['截个图', 'launch-app:snip'],
    ['打开Steam', 'launch-app:steam'],
    ['打开Muse', 'launch-app:muse'],
    ['启动开发模式', 'custom-action:act-dev']
  ];

  for (const [text, expectedAction] of cases) {
    ctx.executed.length = 0;
    const okRes = await tryFastTrack(text, ctx, owner, 'tiered');
    assert.ok(okRes && okRes.handled && !okRes.blocked, `主人应可触发: ${text}`);
    assert.equal(ctx.executed[0], expectedAction, `期望执行 ${expectedAction} (${text})`);

    // 非主人访客在 tiered 模式下必须被拦截
    ctx.executed.length = 0;
    const blockedRes = await tryFastTrack(text, ctx, guest, 'tiered');
    assert.ok(blockedRes && blockedRes.handled && blockedRes.blocked, `访客应被拦截: ${text}`);
    assert.equal(ctx.executed.length, 0);
  }

  // AI 回复附带的 open-url / launch-app 同样受二次硬校验拦截
  const aiOut = '好的。[[ACTION:open-url:https://www.bilibili.com]] [[ACTION:launch-app:calc]]';
  ctx.executed.length = 0;
  const gRes = await executeTaggedActions(aiOut, ctx, guest, 'tiered');
  assert.deepEqual(gRes.actions, []);
  assert.deepEqual(gRes.blockedActions, ['open-url:https://www.bilibili.com', 'launch-app:calc']);
});

test('executeTaggedActions 解析并二次拦截 AI 附带的高危控制标签', async () => {
  const guest = normalizeSpeaker({ name: '访客', role: 'guest', score: 0.22, verified: false, enrolledCount: 1 });
  const ctx = makeMockCtx();
  const aiText = '好的，已切歌并尝试开机。[[ACTION:media-next]] [[ACTION:wol]] [[ACTION:note:记得喝水]]';

  const { actions, blockedActions } = await executeTaggedActions(aiText, ctx, guest, 'tiered');
  assert.deepEqual(actions, ['media-next', 'note:记得喝水']);
  assert.deepEqual(blockedActions, ['wol']);
  assert.deepEqual(ctx.executed, ['media-next', 'note:记得喝水']);
});

test('sanitizeForSpeech 清理动作标签、思考过程与 Markdown 符号', () => {
  const raw = '<think>内部推理</think>**你好**，这是`代码`和[链接](https://example.com)。\n[[ACTION:media-next]]';
  const clean = sanitizeForSpeech(raw);
  assert.equal(clean, '你好，这是代码和链接。');
});

test('短时对话记忆遵守 5 轮上限与 3 分钟 TTL 过期', () => {
  clearConversationMemory();
  const t0 = 1_700_000_000_000;
  for (let i = 1; i <= 7; i++) {
    appendHistoryTurn(`问${i}`, `答${i}`, true, t0 + i * 1000);
  }
  const active = getActiveHistory(true, t0 + 10_000);
  assert.equal(active.length, 10); // 最近 5 轮
  assert.equal(active[0].content, '问3');
  assert.equal(active[active.length - 1].content, '答7');

  // 超过 3 分钟后自动过期清空
  assert.deepEqual(getActiveHistory(true, t0 + 7000 + MEMORY_TTL_MS + 1), []);
  clearConversationMemory();
});
