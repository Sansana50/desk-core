#!/usr/bin/env node
// =========================================================================
// Desk Core -> Desk Hub 零构建共享模块同步、清单锁定与 DOM 契约校验 (scripts/sync-shared-ui.js)
// 唯一真相源 (Source of Truth)：desk-core
//
// 用法：
//   - node scripts/sync-shared-ui.js             将 9 个共享文件从 desk-core 同步到 ../desk-hub 并刷新双仓 shared-ui.manifest.json
//   - node scripts/sync-shared-ui.js --check     Fail-Closed 硬校验：无论兄弟仓是否存在，均校验 manifest 哈希 + DOM 契约；兄弟仓存在时再校验跨仓零漂移
//   - node scripts/sync-shared-ui.js --manifest  仅基于当前 desk-core 刷新本仓 shared-ui.manifest.json（用于无兄弟仓环境）
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CORE_ROOT = path.resolve(__dirname, '..');
const HUB_ROOT = path.resolve(CORE_ROOT, '..', 'desk-hub');
const MANIFEST_NAME = 'shared-ui.manifest.json';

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

// app.js 中仅在 Desk Hub 独立壳存在的条件判空元素 ID
const CORE_OPTIONAL_CROSS_SHELL_IDS = new Set([
  'hubLifeMemDesc',
  'btnHubSyncMiHealth'
]);

function sha256Normalized(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function computeManifest(rootDir) {
  const files = {};
  for (const rel of SHARED_FILES) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing shared file: ${full}`);
    }
    files[rel] = sha256Normalized(full);
  }
  return {
    schemaVersion: 1,
    sourceOfTruth: 'desk-core',
    sharedFiles: files
  };
}

function verifyDomContract(rootDir, jsRelFiles, optionalIds) {
  const htmlPath = path.join(rootDir, 'public', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const htmlIds = new Set();
  const dupIds = [];
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    if (htmlIds.has(m[1])) dupIds.push(m[1]);
    htmlIds.add(m[1]);
  }
  if (dupIds.length > 0) {
    throw new Error(`${path.basename(rootDir)}/public/index.html 存在重复 DOM id: ${dupIds.join(', ')}`);
  }

  const missingSvg = [];
  for (const m of html.matchAll(/<use\s+[^>]*href="#(ico-[^"]+)"/g)) {
    if (!htmlIds.has(m[1])) missingSvg.push(m[1]);
  }
  if (missingSvg.length > 0) {
    throw new Error(`${path.basename(rootDir)}/public/index.html 引用了未定义的 SVG symbol: ${missingSvg.join(', ')}`);
  }

  const missingDom = [];
  for (const jf of jsRelFiles) {
    const js = fs.readFileSync(path.join(rootDir, jf), 'utf8');
    const seenRefs = new Set();
    for (const m of js.matchAll(/(?:\$|el|document\.getElementById)\(\s*['"]([A-Za-z][A-Za-z0-9_-]+)['"]\s*\)/g)) {
      const id = m[1];
      if (seenRefs.has(id) || optionalIds.has(id)) continue;
      seenRefs.add(id);
      if (!htmlIds.has(id)) missingDom.push(`${jf}:#${id}`);
    }
    for (const m of js.matchAll(/uiIcon\(\s*['"]([a-z0-9-]+)['"]/g)) {
      const sym = 'ico-' + m[1];
      if (!htmlIds.has(sym)) missingDom.push(`${jf}:svg#${sym}`);
    }
  }
  if (missingDom.length > 0) {
    throw new Error(`DOM 契约校验失败（JS 引用了 index.html 中不存在的元素或图标）:\n  - ${missingDom.join('\n  - ')}`);
  }
}

function readManifestStrict(rootDir) {
  const manifestPath = path.join(rootDir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${MANIFEST_NAME} in ${rootDir} (run "node scripts/sync-shared-ui.js" in desk-core)`);
  }
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!parsed || parsed.sourceOfTruth !== 'desk-core' || !parsed.sharedFiles || typeof parsed.sharedFiles !== 'object') {
    throw new Error(`Invalid ${MANIFEST_NAME} format in ${rootDir}`);
  }
  return parsed;
}

function runCheck() {
  // 1. 始终强制校验本仓 shared-ui.manifest.json（绝不因缺少兄弟仓而 Fail-Open 跳过）
  const manifest = readManifestStrict(CORE_ROOT);
  const manifestDrifted = [];
  for (const rel of SHARED_FILES) {
    const full = path.join(CORE_ROOT, rel);
    if (!fs.existsSync(full)) {
      manifestDrifted.push(`${rel} (missing file)`);
      continue;
    }
    const actual = sha256Normalized(full);
    if (manifest.sharedFiles[rel] !== actual) {
      manifestDrifted.push(`${rel} (manifest mismatch — run "npm run sync-ui" in desk-core)`);
    }
  }
  if (manifestDrifted.length > 0) {
    console.error(`[sync-shared] Manifest drift detected in desk-core:\n  - ${manifestDrifted.join('\n  - ')}`);
    process.exit(1);
  }

  // 2. 始终强制校验 desk-core 的 DOM 契约闭合
  verifyDomContract(CORE_ROOT, ['public/app.js', 'public/core-addon.js'], CORE_OPTIONAL_CROSS_SHELL_IDS);

  // 3. 若相邻 ../desk-hub 存在，进一步执行跨仓字节级零漂移断言
  if (fs.existsSync(HUB_ROOT)) {
    const hubManifest = readManifestStrict(HUB_ROOT);
    const crossDrifted = [];
    for (const rel of SHARED_FILES) {
      const src = path.join(CORE_ROOT, rel);
      const dst = path.join(HUB_ROOT, rel);
      if (!fs.existsSync(dst) || sha256Normalized(src) !== sha256Normalized(dst)) {
        crossDrifted.push(rel);
      } else if (hubManifest.sharedFiles[rel] !== manifest.sharedFiles[rel]) {
        crossDrifted.push(`${rel} (desk-hub manifest mismatch)`);
      }
    }
    if (crossDrifted.length > 0) {
      console.error(`[sync-shared] Drift detected between desk-core (source) and ../desk-hub:\n  - ${crossDrifted.join('\n  - ')}`);
      process.exit(1);
    }
    console.log(`[sync-shared] OK: manifest verified, DOM contract closed, and all ${SHARED_FILES.length} shared files match ../desk-hub.`);
  } else {
    console.log(`[sync-shared] OK (standalone CI): manifest verified & DOM contract closed for all ${SHARED_FILES.length} shared files.`);
  }
}

function runSync({ manifestOnly = false } = {}) {
  verifyDomContract(CORE_ROOT, ['public/app.js', 'public/core-addon.js'], CORE_OPTIONAL_CROSS_SHELL_IDS);
  const manifest = computeManifest(CORE_ROOT);
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';
  fs.writeFileSync(path.join(CORE_ROOT, MANIFEST_NAME), manifestJson, 'utf8');

  if (manifestOnly) {
    console.log(`[sync-shared] Updated desk-core/${MANIFEST_NAME} (${SHARED_FILES.length} files).`);
    return;
  }

  if (!fs.existsSync(HUB_ROOT)) {
    console.error(`[sync-shared] Sibling ../desk-hub not found at ${HUB_ROOT}. Use --manifest to refresh desk-core manifest only.`);
    process.exit(1);
  }

  let synced = 0;
  for (const rel of SHARED_FILES) {
    const src = path.join(CORE_ROOT, rel);
    const dst = path.join(HUB_ROOT, rel);
    const same = fs.existsSync(dst) && sha256Normalized(src) === sha256Normalized(dst);
    if (!same) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      synced++;
      console.log(`[sync-shared] desk-core -> desk-hub: ${rel}`);
    }
  }
  fs.writeFileSync(path.join(HUB_ROOT, MANIFEST_NAME), manifestJson, 'utf8');
  console.log(`[sync-shared] Completed desk-core -> desk-hub (${synced} updated, ${SHARED_FILES.length - synced} up-to-date, manifests synced).`);
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check');
  const manifestOnly = process.argv.includes('--manifest');
  try {
    if (checkOnly) runCheck();
    else runSync({ manifestOnly });
  } catch (err) {
    console.error(`[sync-shared] FAILED: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  SHARED_FILES,
  MANIFEST_NAME,
  sha256Normalized,
  computeManifest,
  verifyDomContract
};
