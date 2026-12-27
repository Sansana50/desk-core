#!/usr/bin/env node
// =========================================================================
// Desk Hub ⇄ Desk Core 零构建同源核心模块同步与一致性校验脚本 (scripts/sync-shared-ui.js)
// 用法：
//   - node scripts/sync-shared-ui.js          从相邻 ../desk-hub 同步共享 UI 与基础安全/协议模块
//   - node scripts/sync-shared-ui.js --check  仅执行 SHA-256 字节级一致性断言（发现漂移返回非 0）
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CORE_ROOT = path.resolve(__dirname, '..');
const HUB_ROOT = path.resolve(CORE_ROOT, '..', 'desk-hub');

const SHARED_FILES = [
  'qr.js',
  'public/app.js',
  'public/style.css',
  'public/highlight-card.css',
  'src/security.js',
  'src/config-schema.js',
  'src/otp.js',
  'src/weather.js',
  'src/widgets.js'
];

function sha256Normalized(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

const checkOnly = process.argv.includes('--check');

if (!fs.existsSync(HUB_ROOT)) {
  console.log('[sync-shared] Sibling ../desk-hub not found (standalone CI checkout), skipping sibling comparison.');
  process.exit(0);
}

let drifted = [];
let synced = 0;

for (const rel of SHARED_FILES) {
  const src = path.join(HUB_ROOT, rel);
  const dst = path.join(CORE_ROOT, rel);
  if (!fs.existsSync(src)) {
    console.error(`[sync-shared] Missing source file: ${src}`);
    process.exit(1);
  }
  const same = fs.existsSync(dst) && sha256Normalized(src) === sha256Normalized(dst);
  if (!same) {
    if (checkOnly) {
      drifted.push(rel);
    } else {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      synced++;
      console.log(`[sync-shared] Synced ${rel}`);
    }
  }
}

if (checkOnly) {
  if (drifted.length > 0) {
    console.error(`[sync-shared] Drift detected between desk-hub and desk-core:\n  - ${drifted.join('\n  - ')}`);
    process.exit(1);
  }
  console.log(`[sync-shared] All ${SHARED_FILES.length} shared files are 100% identical.`);
} else {
  console.log(`[sync-shared] Completed (${synced} updated, ${SHARED_FILES.length - synced} already up-to-date).`);
}
