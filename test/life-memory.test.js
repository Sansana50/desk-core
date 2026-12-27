'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createLifeMemoryStore,
  stripTemplateComments,
  isMuseNotification
} = require('../src/life-memory');

test('stripTemplateComments 剥离模板 HTML 注释并整理空行', () => {
  const raw = '# 课程表\n<!-- 这是模板说明 -->\n\n\n- 周一 08:00 高等数学';
  assert.equal(stripTemplateComments(raw), '# 课程表\n\n- 周一 08:00 高等数学');
});

test('isMuseNotification 精准识别来自 Muse 的推送', () => {
  assert.equal(isMuseNotification({ source: 'Muse', title: '15分钟后有高数课' }), true);
  assert.equal(isMuseNotification({ source: 'Facebook.Muse', title: '提醒' }), true);
  assert.equal(isMuseNotification({ source: '微信', title: '新消息' }), false);
  assert.equal(isMuseNotification(null), false);
});

test('createLifeMemoryStore 支持持久化缓存、离线备忘回写队列与 Muse 通知沉淀', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-core-lm-'));
  const filePath = path.join(tmpDir, 'life-memory.json');
  const museFeedPath = path.join(tmpDir, 'muse-feed.json');
  let clock = 1_766_800_000_000;

  try {
    const store = createLifeMemoryStore({ filePath, museFeedPath, nowFn: () => clock });

    // 1) 从电脑同步 DeskMemory 快照
    store.applyPcSnapshot({
      dir: 'C:\\Users\\Demo\\Documents\\DeskMemory',
      version: 'schedule.md:1:100',
      files: [
        { name: 'schedule.md', content: '# 课表\n<!-- 注释 -->\n- 周一 08:00 高等数学 (教3-201)', mtimeMs: clock }
      ]
    });

    // 2) 电脑离线时新增备忘：立即写入本地缓存并进入待回写队列
    const rMemo = store.appendMemoLocalAndQueue('明天下午两点交实验报告');
    assert.equal(rMemo.ok, true);
    assert.equal(store.getSummary().pendingCount, 1);

    // 3) 归档 Muse 通知（去重且忽略非 Muse 通知）
    const added = store.ingestNotifications([
      { id: '1', source: 'Muse', title: '上课提醒', body: '15分钟后教3-201有高数课', ts: clock },
      { id: '2', source: 'Muse', title: '上课提醒', body: '15分钟后教3-201有高数课', ts: clock + 5000 },
      { id: '3', source: '微信', title: '张三', body: '晚上吃啥', ts: clock }
    ]);
    assert.equal(added, 1);

    // 4) 重载验证 24h 持久化与提示词拼装
    const reloaded = createLifeMemoryStore({ filePath, museFeedPath, nowFn: () => clock });
    const prompt = reloaded.buildPromptContext();
    assert.match(prompt, /高等数学/);
    assert.doesNotMatch(prompt, /<!--/);
    assert.match(prompt, /明天下午两点交实验报告/);
    assert.match(prompt, /电脑 Muse 近期推送动态/);
    assert.match(prompt, /15分钟后教3-201有高数课/);

    // 5) 电脑开机上线后自动冲刷离线队列（先模拟一次失败保留队列，再成功清空）
    const flFail = await reloaded.flushPendingToPc(async () => ({ ok: false }));
    assert.equal(flFail.flushed, 0);
    assert.equal(flFail.remaining, 1);

    const sent = [];
    const flOk = await reloaded.flushPendingToPc(async (item) => {
      sent.push(item);
      return { ok: true };
    });
    assert.equal(flOk.flushed, 1);
    assert.equal(flOk.remaining, 0);
    assert.equal(sent[0].file, 'memo.md');
    assert.equal(sent[0].text, '明天下午两点交实验报告');
    assert.equal(reloaded.getSummary().pendingCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
