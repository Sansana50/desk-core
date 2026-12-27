'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseCnInt,
  parseMinutesFromText,
  formatReminderTimeZh,
  parseReminderFromText,
  parseReminderActionSpec,
  createReminderStore
} = require('../src/reminders');

test('parseCnInt 正确转换中文和阿拉伯数字', () => {
  assert.equal(parseCnInt('0'), 0);
  assert.equal(parseCnInt('15'), 15);
  assert.equal(parseCnInt('十'), 10);
  assert.equal(parseCnInt('十二'), 12);
  assert.equal(parseCnInt('二十'), 20);
  assert.equal(parseCnInt('二十五'), 25);
  assert.equal(parseCnInt('两'), 2);
  assert.ok(Number.isNaN(parseCnInt('')));
});

test('parseMinutesFromText 解析番茄钟中文/数字时长', () => {
  assert.equal(parseMinutesFromText('开启二十分钟番茄钟'), 20);
  assert.equal(parseMinutesFromText('倒计时半小时'), 30);
  assert.equal(parseMinutesFromText('45分钟专注'), 45);
  assert.equal(parseMinutesFromText('开启番茄钟'), 25);
});

test('parseReminderFromText 正确解析相对时间提醒', () => {
  const base = new Date(2026, 11, 27, 14, 0, 0, 0);

  const r1 = parseReminderFromText('10分钟后提醒我拿外卖', base);
  assert.ok(r1);
  assert.equal(r1.triggerAt - base.getTime(), 10 * 60 * 1000);
  assert.equal(r1.text, '拿外卖');

  const r2 = parseReminderFromText('半小时后叫我喝水', base);
  assert.ok(r2);
  assert.equal(r2.triggerAt - base.getTime(), 30 * 60 * 1000);
  assert.equal(r2.text, '喝水');

  const r3 = parseReminderFromText('30秒后测试提醒', base);
  assert.ok(r3);
  assert.equal(r3.triggerAt - base.getTime(), 30 * 1000);
  assert.equal(r3.text, '测试提醒');

  const r4 = parseReminderFromText('一小时二十分钟后提醒我关火', base);
  assert.ok(r4);
  assert.equal(r4.triggerAt - base.getTime(), 80 * 60 * 1000);
  assert.equal(r4.text, '关火');
});

test('parseReminderFromText 优先解析绝对时间而不被分钟正则误伤', () => {
  const base = new Date(2026, 11, 27, 14, 0, 0, 0);

  const r1 = parseReminderFromText('明天早上8点15分提醒我开会', base);
  assert.ok(r1);
  const d1 = new Date(r1.triggerAt);
  assert.equal(d1.getDate(), 28);
  assert.equal(d1.getHours(), 8);
  assert.equal(d1.getMinutes(), 15);
  assert.equal(r1.text, '开会');

  const r2 = parseReminderFromText('晚上10点半提醒我睡觉', base);
  assert.ok(r2);
  const d2 = new Date(r2.triggerAt);
  assert.equal(d2.getDate(), 27);
  assert.equal(d2.getHours(), 22);
  assert.equal(d2.getMinutes(), 30);
  assert.equal(r2.text, '睡觉');

  // 当天已过时刻自动顺延到明天
  const r3 = parseReminderFromText('上午9点提醒我打卡', base);
  assert.ok(r3);
  const d3 = new Date(r3.triggerAt);
  assert.equal(d3.getDate(), 28);
  assert.equal(d3.getHours(), 9);
  assert.equal(d3.getMinutes(), 0);
});

test('parseReminderFromText 拒绝查询与取消类语句', () => {
  const base = new Date(2026, 11, 27, 14, 0, 0, 0);
  assert.equal(parseReminderFromText('取消拿外卖的提醒', base), null);
  assert.equal(parseReminderFromText('查看所有定时提醒', base), null);
  assert.equal(parseReminderFromText('今天天气怎么样', base), null);
});

test('parseReminderActionSpec 解析 AI 标签时间格式', () => {
  const nowMs = new Date(2026, 11, 27, 20, 0, 0, 0).getTime();

  const s1 = parseReminderActionSpec('+15m|取快递', nowMs);
  assert.ok(s1);
  assert.equal(s1.triggerAt, nowMs + 15 * 60 * 1000);
  assert.equal(s1.text, '取快递');

  const s2 = parseReminderActionSpec('22:30|洗漱睡觉', nowMs);
  assert.ok(s2);
  assert.equal(new Date(s2.triggerAt).getHours(), 22);
  assert.equal(new Date(s2.triggerAt).getMinutes(), 30);
  assert.equal(s2.text, '洗漱睡觉');

  const s3 = parseReminderActionSpec('2026-12-28 08:30|早会', nowMs);
  assert.ok(s3);
  assert.equal(new Date(s3.triggerAt).getDate(), 28);
  assert.equal(s3.text, '早会');

  assert.equal(parseReminderActionSpec('invalid', nowMs), null);
});

test('formatReminderTimeZh 格式化秒级、今天与明天时间', () => {
  const base = new Date(2026, 11, 27, 14, 0, 0, 0).getTime();
  assert.match(formatReminderTimeZh(base + 30 * 1000, base), /^30 秒后/);
  assert.equal(formatReminderTimeZh(new Date(2026, 11, 27, 22, 30, 0, 0).getTime(), base), '今天 22:30');
  assert.equal(formatReminderTimeZh(new Date(2026, 11, 28, 8, 15, 0, 0).getTime(), base), '明天 08:15');
});

test('createReminderStore 支持持久化、关键词取消与单次到点触发', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-core-rem-'));
  const filePath = path.join(tmpDir, 'reminders.json');
  let clock = 1_700_000_000_000;
  const fired = [];

  try {
    const store = createReminderStore({
      filePath,
      nowFn: () => clock,
      onDue: (rem) => fired.push(rem.text)
    });

    const bad = store.add({ text: '过期提醒', triggerAt: clock + 500 });
    assert.equal(bad.ok, false);

    const a1 = store.add({ text: '拿外卖', triggerAt: clock + 10_000 });
    const a2 = store.add({ text: '喝水', triggerAt: clock + 20_000 });
    assert.equal(a1.ok, true);
    assert.equal(a2.ok, true);
    assert.equal(store.getActive().length, 2);

    // 按关键词取消
    const c1 = store.cancelByKeyword('外卖');
    assert.equal(c1.ok, true);
    assert.equal(c1.removed, 1);
    assert.equal(store.getActive().length, 1);

    // 持久化重读
    const reloaded = createReminderStore({
      filePath,
      nowFn: () => clock,
      onDue: (rem) => fired.push(rem.text)
    });
    assert.equal(reloaded.getActive().length, 1);
    assert.equal(reloaded.getActive()[0].text, '喝水');

    // 到点仅触发一次
    clock += 21_000;
    assert.equal(reloaded.checkDue().length, 1);
    assert.deepEqual(fired, ['喝水']);
    assert.equal(reloaded.checkDue().length, 0);
    assert.equal(reloaded.getActive().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
