#!/usr/bin/env node
// =========================================================================
// Desk Core -> Desk Hub 零构建共享模块同步、清单锁定与 DOM 契约校验 (scripts/sync-shared-ui.js)
// 唯一真相源 (Source of Truth)：desk-core
//
// 用法：
//   - node scripts/sync-shared-ui.js             将共享文件从 desk-core 同步到 ../desk-hub 并刷新双仓 shared-ui.manifest.json
//   - node scripts/sync-shared-ui.js --check     Fail-Closed 硬校验：无论兄弟仓是否存在，均校验 manifest 哈希 + DOM 契约；兄弟仓存在时再校验跨仓零漂移与双端白名单闭合
//   - node scripts/sync-shared-ui.js --manifest  仅基于当前 desk-core 刷新本仓 shared-ui.manifest.json（用于无兄弟仓环境）
// =========================================================================

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CORE_ROOT = path.resolve(__dirname, '..');
const HUB_ROOT = path.resolve(CORE_ROOT, '..', 'desk-hub');
const MANIFEST_NAME = 'shared-ui.manifest.json';

const SHARED_FRONTEND_SCRIPTS = [
  'public/js/i18n.js',
  'public/js/sse-client.js',
  'public/js/settings-and-controls.js',
  'public/js/demo-mode.js',
  'public/app.js'
];

const SHARED_FILES = [
  'qr.js',
  ...SHARED_FRONTEND_SCRIPTS,
  'public/style.css',
  'public/highlight-card.css',
  'src/security.js',
  'src/outbound-fetch.js',
  'src/doctor-kit.js',
  'src/config-schema.js',
  'src/otp.js',
  'src/weather.js',
  'src/widgets.js'
];

// app.js 中仅在对端外壳存在的条件判空元素 ID（兄弟仓存在时会反向断言对端 HTML 确有定义，防止白名单腐烂）
const CORE_OPTIONAL_CROSS_SHELL_IDS = new Set([
  'hubLifeMemDesc',
  'btnHubSyncMiHealth'
]);
const HUB_OPTIONAL_CROSS_SHELL_IDS = new Set([
  'modalCore'
]);

// 精确匹配 HTML 标签 id="..." 属性（排除 data-id="..." 等自定义属性）
const HTML_ID_ATTR_RE = /(?:^|[\s<])id="([^"]+)"/g;
// 精确匹配独立函数调用 $('id') / el('id') / document.getElementById('id')（加前置词边界，杜绝 cancel('x') / label('x') 误报）
const JS_DOM_ID_REF_RE = /(?<![A-Za-z0-9_$.])(?:\$|el|document\.getElementById)\s*\(\s*['"]([A-Za-z][A-Za-z0-9_-]+)['"]\s*\)/g;

function sha256Normalized(filePath) {
  const text = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractHtmlIds(htmlText) {
  const htmlIds = new Set();
  const dupIds = [];
  for (const m of htmlText.matchAll(HTML_ID_ATTR_RE)) {
    if (htmlIds.has(m[1])) dupIds.push(m[1]);
    htmlIds.add(m[1]);
  }
  return { htmlIds, dupIds };
}

function extractJsDomRefs(jsText) {
  const refs = new Set();
  for (const m of jsText.matchAll(JS_DOM_ID_REF_RE)) {
    refs.add(m[1]);
  }
  return refs;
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
  const { htmlIds, dupIds } = extractHtmlIds(html);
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
    const refs = extractJsDomRefs(js);
    for (const id of refs) {
      if (optionalIds.has(id)) continue;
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
  return htmlIds;
}

function readManifestStrict(rootDir) {
  const manifestPath = path.join(rootDir, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${MANIFEST_NAME} in ${rootDir} (run "node scripts/sync-shared-ui.js" in desk-core)`);
  }
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (
    !parsed ||
    parsed.schemaVersion !== 1 ||
    parsed.sourceOfTruth !== 'desk-core' ||
    !parsed.sharedFiles ||
    typeof parsed.sharedFiles !== 'object'
  ) {
    throw new Error(`Invalid ${MANIFEST_NAME} format or schemaVersion in ${rootDir}`);
  }
  const actualKeys = Object.keys(parsed.sharedFiles).sort();
  const expectedKeys = [...SHARED_FILES].sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((k, i) => k !== expectedKeys[i])) {
    throw new Error(`${MANIFEST_NAME} key set mismatch in ${rootDir} (expected ${expectedKeys.length} exact entries)`);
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
  const coreHtmlIds = verifyDomContract(CORE_ROOT, [...SHARED_FRONTEND_SCRIPTS, 'public/js/core-voice-approval.js', 'public/core-addon.js'], CORE_OPTIONAL_CROSS_SHELL_IDS);

  // 3. 若相邻 ../desk-hub 存在，联动校验跨仓零漂移、desk-hub DOM 契约以及跨壳白名单对端存在性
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

    const hubHtmlIds = verifyDomContract(HUB_ROOT, SHARED_FRONTEND_SCRIPTS, HUB_OPTIONAL_CROSS_SHELL_IDS);
    for (const id of CORE_OPTIONAL_CROSS_SHELL_IDS) {
      if (!hubHtmlIds.has(id)) {
        throw new Error(`Stale CORE_OPTIONAL_CROSS_SHELL_IDS entry: #${id} does not exist in ../desk-hub/public/index.html`);
      }
    }
    for (const id of HUB_OPTIONAL_CROSS_SHELL_IDS) {
      if (!coreHtmlIds.has(id)) {
        throw new Error(`Stale HUB_OPTIONAL_CROSS_SHELL_IDS entry: #${id} does not exist in desk-core/public/index.html`);
      }
    }

    console.log(`[sync-shared] OK: manifest verified, both DOM contracts closed, and all ${SHARED_FILES.length} shared files match ../desk-hub.`);
  } else {
    console.log(`[sync-shared] OK (standalone CI): manifest verified & DOM contract closed for all ${SHARED_FILES.length} shared files.`);
  }
}

function runSync({ manifestOnly = false } = {}) {
  // 先校验目标条件再落盘，防止缺少兄弟仓时半途写脏 desk-core manifest
  if (!manifestOnly && !fs.existsSync(HUB_ROOT)) {
    console.error(`[sync-shared] Sibling ../desk-hub not found at ${HUB_ROOT}. Use --manifest to refresh desk-core manifest only.`);
    process.exit(1);
  }

  verifyDomContract(CORE_ROOT, [...SHARED_FRONTEND_SCRIPTS, 'public/js/core-voice-approval.js', 'public/core-addon.js'], CORE_OPTIONAL_CROSS_SHELL_IDS);
  const manifest = computeManifest(CORE_ROOT);
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n';

  if (manifestOnly) {
    fs.writeFileSync(path.join(CORE_ROOT, MANIFEST_NAME), manifestJson, 'utf8');
    console.log(`[sync-shared] Updated desk-core/${MANIFEST_NAME} (${SHARED_FILES.length} files).`);
    return;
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
  fs.writeFileSync(path.join(CORE_ROOT, MANIFEST_NAME), manifestJson, 'utf8');
  fs.writeFileSync(path.join(HUB_ROOT, MANIFEST_NAME), manifestJson, 'utf8');
  verifyDomContract(HUB_ROOT, SHARED_FRONTEND_SCRIPTS, HUB_OPTIONAL_CROSS_SHELL_IDS);
  console.log(`[sync-shared] Completed desk-core -> desk-hub (${synced} updated, ${SHARED_FILES.length - synced} up-to-date, manifests & DOM contracts verified).`);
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
  extractHtmlIds,
  extractJsDomRefs,
  computeManifest,
  readManifestStrict,
  verifyDomContract
};
