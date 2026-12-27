'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  isAllowedIP,
  isRequestAuthorized,
  normalizeVoicePrefs,
  normalizePcNode,
  maskSecret
} = require('../src/config');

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

test('isRequestAuthorized 支持 Header Bearer 与 Query Token 校验', () => {
  const urlWithTok = new URL('http://localhost/api/config?token=my-secret');
  const urlPlain = new URL('http://localhost/api/config');
  assert.equal(isRequestAuthorized({ headers: {} }, urlPlain, ''), true);
  assert.equal(isRequestAuthorized({ headers: { authorization: 'Bearer my-secret' } }, urlPlain, 'my-secret'), true);
  assert.equal(isRequestAuthorized({ headers: { 'x-deskhub-token': 'my-secret' } }, urlPlain, 'my-secret'), true);
  assert.equal(isRequestAuthorized({ headers: {} }, urlWithTok, 'my-secret'), true);
  assert.equal(isRequestAuthorized({ headers: {} }, urlPlain, 'my-secret'), false);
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
