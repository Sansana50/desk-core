'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isAllowedIP,
  isRequestAuthorized,
  buildPairingUrl,
  normalizeVoicePrefs,
  normalizePcNode,
  maskSecret
} = require('../src/config');
const {
  parseLinuxMemInfo,
  readEdgeMemory
} = require('../src/edge-telemetry');

const REPO_ROOT = path.resolve(__dirname, '..');

test('isAllowedIP 仅放行本机、私网和 Tailscale 网段', () => {
  assert.equal(isAllowedIP('127.0.0.1'), true);
  assert.equal(isAllowedIP('::ffff:192.168.1.88'), true);
  assert.equal(isAllowedIP('10.0.0.5'), true);
  assert.equal(isAllowedIP('172.16.0.1'), true);
  assert.equal(isAllowedIP('172.31.255.254'), true);
  assert.equal(isAllowedIP('100.64.0.1'), true);
  assert.equal(isAllowedIP('100.127.255.254'), true);

  assert.equal(isAllowedIP('8.8.8.8'), false);
  assert.equal(isAllowedIP('172.32.0.1'), false);
  assert.equal(isAllowedIP('100.63.0.1'), false);
  assert.equal(isAllowedIP(''), false);
});

test('isRequestAuthorized 严格 Fail-Closed 原语：支持 Header Bearer、默认拒绝空口令与 ?token=', () => {
  const urlWithTok = new URL('http://localhost/api/config?token=my-secret');
  const urlPlain = new URL('http://localhost/api/config');
  assert.equal(isRequestAuthorized({ headers: {} }, urlPlain, ''), false);
  assert.equal(isRequestAuthorized({ headers: {} }, urlPlain, '', { allowUnauthenticated: true }), true);
  assert.equal(isRequestAuthorized({ headers: { authorization: 'Bearer my-secret' } }, urlPlain, 'my-secret'), true);
  assert.equal(isRequestAuthorized({ headers: { 'x-deskhub-token': 'my-secret' } }, urlPlain, 'my-secret'), true);
  assert.equal(isRequestAuthorized({ headers: {} }, urlWithTok, 'my-secret'), false);
  assert.equal(isRequestAuthorized({ headers: {} }, urlWithTok, 'my-secret', { allowQueryToken: true }), true);
  assert.equal(isRequestAuthorized({ headers: {} }, urlPlain, 'my-secret'), false);
  assert.equal(buildPairingUrl('http://192.168.1.20:8890/', 'tok#1'), 'http://192.168.1.20:8890/#token=tok%231');
});

test('边缘内存遥测：Linux /proc/meminfo 优先使用 MemAvailable 剔除可回收缓存误报，非 Linux 平滑回退', () => {
  const sampleMemInfo = [
    'MemTotal:        3774874 kB',
    'MemFree:          450000 kB',
    'MemAvailable:    1509950 kB',
    'Buffers:           80000 kB',
    'Cached:          1050000 kB',
    'SReclaimable:      90000 kB',
    'SwapTotal:       2097152 kB',
    'SwapFree:        1572864 kB'
  ].join('\n');

  const parsed = parseLinuxMemInfo(sampleMemInfo);
  assert.ok(parsed);
  assert.equal(parsed.totalBytes, 3774874 * 1024);
  assert.equal(parsed.availableBytes, 1509950 * 1024);

  const linuxMem = readEdgeMemory({
    platform: 'linux',
    fsMod: { readFileSync: () => sampleMemInfo },
    osMod: { totalmem: () => 3774874 * 1024, freemem: () => 450000 * 1024 }
  });
  assert.equal(linuxMem.memSource, 'proc-meminfo');
  // 按 MemAvailable 计算真实占用为 60%，而不是 os.freemem 算出的虚高 88%
  assert.equal(linuxMem.memPercent, 60);
  assert.ok(linuxMem.memAvailableGB >= 1.4 && linuxMem.memAvailableGB <= 1.5);
  assert.ok(linuxMem.memCacheGB >= 1.1);
  assert.equal(linuxMem.swapTotalGB, 2);
  assert.equal(linuxMem.swapUsedGB, 0.5);

  const androidMem = readEdgeMemory({
    platform: 'android',
    fsMod: { readFileSync: () => sampleMemInfo },
    osMod: { totalmem: () => 3774874 * 1024, freemem: () => 450000 * 1024 }
  });
  assert.equal(androidMem.memSource, 'proc-meminfo');
  assert.equal(androidMem.memPercent, 60);

  const winMem = readEdgeMemory({
    platform: 'win32',
    osMod: { totalmem: () => 4 * 1024 ** 3, freemem: () => 1 * 1024 ** 3 }
  });
  assert.equal(winMem.memSource, 'os-freemem');
  assert.equal(winMem.memPercent, 75);
  assert.equal(winMem.memAvailableGB, 1);
});

test('normalizeVoicePrefs 默认不打断电脑音乐且限制追问秒数范围', () => {
  const def = normalizeVoicePrefs({});
  assert.equal(def.autoDuckPcMedia, false);
  assert.equal(def.followUpEnabled, true);
  assert.equal(def.followUpSec, 5);
  assert.equal(def.memoryEnabled, true);

  assert.equal(normalizeVoicePrefs({ autoDuckPcMedia: true, followUpSec: 99 }).autoDuckPcMedia, true);
  assert.equal(normalizeVoicePrefs({ followUpSec: 99 }).followUpSec, 10);
  assert.equal(normalizeVoicePrefs({ followUpSec: 1 }).followUpSec, 3);
});

test('maskSecret 与 normalizePcNode 正确脱敏与规范化', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('short'), '****');
  assert.equal(maskSecret('oc_sk_1234567890abcdef'), 'oc_s••••cdef');

  const node = normalizePcNode({ baseUrl: 'http://192.168.1.50:8899///', mac: 'aa:bb:cc:dd:ee:ff' });
  assert.equal(node.baseUrl, 'http://192.168.1.50:8899');
  assert.equal(node.mac, 'AA:BB:CC:DD:EE:FF');
});

test('隐私与密钥防泄漏扫描：源码中不得包含真实 API Key 或个人敏感凭证', () => {
  const SKIP_DIRS = new Set(['.git', 'data', 'node_modules', 'build', '.gradle', '.idea', 'assets']);
  const TEXT_EXTS = new Set(['.js', '.json', '.kt', '.kts', '.xml', '.css', '.html', '.md', '.sh', '.ps1', '.yml', '.yaml']);

  const SECRET_PATTERNS = [
    { name: 'OpenCode API Key', re: /\boc_sk_[A-Za-z0-9_-]{12,}\b/ },
    { name: 'OpenAI/Anthropic Key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
    { name: 'GitHub PAT', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
    { name: 'Hardcoded Tailscale IP', re: /\b100\.(?:6[5-9]|[7-9]\d|1[01]\d|12[0-6])\.\d{1,3}\.\d{1,3}\b/ }
  ];

  const violations = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
      if (rel === 'public/local-theme.css') continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!TEXT_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      // 跳过当前测试文件自身包含的示例脱敏字符串
      if (rel === 'test/config-and-privacy.test.js') continue;

      const content = fs.readFileSync(full, 'utf8');
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(content)) {
          violations.push(`${rel}: matched ${pat.name}`);
        }
      }
    }
  }

  walk(REPO_ROOT);
  assert.deepEqual(violations, [], `发现疑似敏感信息泄漏：\n${violations.join('\n')}`);
});
