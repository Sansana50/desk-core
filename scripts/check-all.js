#!/usr/bin/env node
// =========================================================================
// Desk Core · 全仓自动枚举语法检查、共享清单校验与严格敏感文件防跟踪门禁 (scripts/check-all.js)
// 零第三方依赖：新增任意 .js 模块自动纳入语法检查；CI / CHECK_ALL_STRICT=1 模式下严格 Fail-Closed。
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'android-voice', 'build', 'dist']);
const IS_STRICT = process.env.CI === 'true' || process.env.CHECK_ALL_STRICT === '1';

const FORBIDDEN_TRACKED_PATTERNS = [
  /^data\//i,
  /(^|\/)auth-token$/i,
  /(^|\/)sensor-token$/i,
  /(^|\/)keystore\.properties$/i,
  /(^|\/)local\.properties$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.local\.txt$/i,
  /\.secrets/i,
  /-secrets\./i,
  /\.pem$/i,
  /\.key$/i
];

function collectJsFiles(dir, out = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const ent of entries) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) collectJsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function checkAllJsSyntax() {
  const files = collectJsFiles(ROOT).sort();
  if (!files.length) throw new Error('No .js files discovered for syntax check');
  const publicDir = path.join(ROOT, 'public') + path.sep;
  const maxPublicJsBytes = 65 * 1024;
  for (const file of files) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    if (file.startsWith(publicDir)) {
      const sz = fs.statSync(file).size;
      if (sz > maxPublicJsBytes) {
        throw new Error(`Frontend JS bundle budget exceeded (${(sz / 1024).toFixed(1)}KB > 65KB): ${path.relative(ROOT, file)}`);
      }
    }
  }
  console.log(`[check-all] Syntax & frontend size budget OK: verified ${files.length} JavaScript files automatically.`);
}

function checkIgnoreHygiene() {
  const giPath = path.join(ROOT, '.gitignore');
  if (fs.existsSync(giPath)) {
    const gi = fs.readFileSync(giPath, 'utf8');
    for (const reqPat of ['data/', 'keystore.properties']) {
      if (!gi.includes(reqPat)) {
        throw new Error(`.gitignore 缺少必要防泄漏规则: ${reqPat}`);
      }
    }
  }
  const diPath = path.join(ROOT, '.dockerignore');
  if (fs.existsSync(diPath)) {
    const di = fs.readFileSync(diPath, 'utf8');
    for (const reqPat of ['data', '*.jks', '*.keystore', '*.local.txt']) {
      if (!di.includes(reqPat)) {
        throw new Error(`.dockerignore 缺少必要防泄漏规则: ${reqPat}`);
      }
    }
  }
}

function checkNoTrackedSecrets() {
  const hasGitDir = fs.existsSync(path.join(ROOT, '.git'));
  if (!hasGitDir) {
    if (IS_STRICT) {
      throw new Error('Strict mode (CI/CHECK_ALL_STRICT) requires .git metadata to verify zero tracked secrets');
    }
    return;
  }
  let tracked = '';
  try {
    tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (IS_STRICT) {
      throw new Error(`git ls-files failed in strict mode: ${(err && err.message) || err}`);
    }
    return;
  }
  const violations = [];
  for (const line of tracked.split(/\r?\n/)) {
    const rel = line.trim();
    if (!rel) continue;
    if (FORBIDDEN_TRACKED_PATTERNS.some((re) => re.test(rel))) {
      violations.push(rel);
    }
  }
  if (violations.length > 0) {
    throw new Error(`Forbidden sensitive/runtime files tracked by git:\n  - ${violations.join('\n  - ')}`);
  }
  console.log('[check-all] Git hygiene OK: zero sensitive/runtime files tracked.');
}

function checkSharedUi() {
  const syncScript = path.join(ROOT, 'scripts', 'sync-shared-ui.js');
  execFileSync(process.execPath, [syncScript, '--check'], { cwd: ROOT, stdio: 'inherit' });
}

try {
  checkAllJsSyntax();
  checkIgnoreHygiene();
  checkNoTrackedSecrets();
  checkSharedUi();
} catch (err) {
  console.error('[check-all] FAILED:', (err && err.stderr && err.stderr.toString('utf8')) || (err && err.message) || err);
  process.exit(1);
}
