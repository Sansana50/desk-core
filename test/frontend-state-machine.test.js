'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const FRONTEND_SCRIPTS = [
  'js/i18n.js',
  'js/sse-client.js',
  'js/settings-and-controls.js',
  'js/demo-mode.js',
  'app.js'
];

/**
 * 零依赖轻量浏览器环境桩：直接加载真实 public/app.js 并在内存中暴露状态机测试钩子，
 * 避免引入 jsdom 等第三方依赖，同时真实覆盖封面 Blob 状态机、401/503 诚实状态与口令更新链路。
 */
function createAppSandbox({ fetchImpl, initialToken = '' } = {}) {
  let nowMs = 1_700_000_000_000;
  let blobSeq = 0;
  const createdBlobs = [];
  const revokedBlobs = [];
  const sseUrls = [];
  const sseInstances = [];
  const storageMap = new Map();
  const sessionMap = new Map();
  if (initialToken) storageMap.set('deskHub_token', initialToken);

  function createClassList() {
    const set = new Set();
    return {
      add(...cls) { cls.forEach(c => { if (c) set.add(String(c)); }); },
      remove(...cls) { cls.forEach(c => set.delete(String(c))); },
      toggle(c, force) {
        if (force === undefined) {
          if (set.has(c)) { set.delete(c); return false; }
          set.add(c); return true;
        }
        if (force) set.add(c); else set.delete(c);
        return !!force;
      },
      contains(c) { return set.has(c); },
      toArray() { return Array.from(set); }
    };
  }

  function createMockElement(id = '', tagName = 'DIV') {
    const attrs = new Map();
    const listeners = new Map();
    return {
      id,
      tagName: String(tagName || 'DIV').toUpperCase(),
      className: '',
      classList: createClassList(),
      style: {
        setProperty(k, v) { this[k] = v; },
        removeProperty(k) { delete this[k]; }
      },
      dataset: {},
      textContent: '',
      innerHTML: '',
      value: '',
      checked: false,
      disabled: false,
      src: '',
      title: '',
      href: '',
      width: 0,
      height: 0,
      children: [],
      parentElement: null,
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'title') this.title = String(v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(child) { this.children.push(child); return child; },
      remove() {},
      focus() {},
      select() {},
      click() {},
      querySelector() { return createMockElement('', 'DIV'); },
      querySelectorAll() { return []; },
      closest() { return null; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener() {},
      getBoundingClientRect() { return { width: 1200, height: 800, top: 0, left: 0, right: 1200, bottom: 800 }; },
      getContext() {
        return {
          imageSmoothingEnabled: true,
          clearRect() {},
          drawImage() {},
          getImageData: () => ({ data: new Uint8ClampedArray(24 * 24 * 4) }),
          putImageData() {}
        };
      },
      toDataURL() { return 'data:image/png;base64,MOCKAMBIENT'; }
    };
  }

  const elements = new Map();
  function getEl(id) {
    if (!elements.has(id)) elements.set(id, createMockElement(id));
    return elements.get(id);
  }

  const bodyEl = createMockElement('__body__', 'BODY');
  const rootEl = createMockElement('__html__', 'HTML');
  const headEl = createMockElement('__head__', 'HEAD');

  const documentStub = {
    body: bodyEl,
    documentElement: rootEl,
    head: headEl,
    visibilityState: 'visible',
    hidden: false,
    title: 'Desk Core',
    getElementById: (id) => getEl(id),
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => createMockElement('', tag),
    addEventListener() {},
    removeEventListener() {}
  };

  const localStorageStub = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); },
    clear: () => { storageMap.clear(); }
  };

  const sessionStorageStub = {
    getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
    setItem: (k, v) => { sessionMap.set(k, String(v)); },
    removeItem: (k) => { sessionMap.delete(k); },
    clear: () => { sessionMap.clear(); }
  };

  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      sseUrls.push(url);
      sseInstances.push(this);
    }
    addEventListener(ev, fn) { this.listeners.set(ev, fn); }
    close() { this.closed = true; }
  }

  class MockImage {
    set src(val) {
      this._src = val;
      if (val) {
        queueMicrotask(() => {
          if (typeof this.onload === 'function') this.onload();
        });
      }
    }
    get src() { return this._src || ''; }
  }

  const RealDate = Date;
  class ControlledDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() { return nowMs; }
  }

  let fetchHandler = fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}', blob: async () => ({ size: 16 }) }));
  const fetchCalls = [];
  async function wrappedFetch(url, opts = {}) {
    fetchCalls.push({ url, opts });
    return fetchHandler(url, opts);
  }

  const URLStub = {
    createObjectURL(blob) {
      blobSeq += 1;
      const u = `blob:desk-test/${blobSeq}`;
      createdBlobs.push({ url: u, blob });
      return u;
    },
    revokeObjectURL(url) {
      revokedBlobs.push(url);
    }
  };

  // 不真正挂载长定时器，防止测试进程残留句柄
  let timerSeq = 0;
  const noopSetTimer = () => { timerSeq += 1; return timerSeq; };
  const noopClearTimer = () => {};

  const windowStub = {
    location: { href: 'http://127.0.0.1:8890/', pathname: '/', search: '', hash: '', reload() {} },
    history: { replaceState() {} },
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    document: documentStub,
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    navigator: { language: 'zh-CN', clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    requestAnimationFrame: (fn) => { noopSetTimer(fn); return 1; },
    cancelAnimationFrame() {},
    fetch: wrappedFetch,
    EventSource: MockEventSource,
    URL: URLStub,
    Image: MockImage,
    setTimeout: noopSetTimer,
    clearTimeout: noopClearTimer,
    setInterval: noopSetTimer,
    clearInterval: noopClearTimer,
    Date: ControlledDate,
    AbortController,
    TextDecoder,
    URLSearchParams,
    console: { log() {}, warn() {}, error() {} }
  };
  windowStub.window = windowStub;
  windowStub.self = windowStub;
  windowStub.globalThis = windowStub;

  const ctx = vm.createContext(windowStub);

  for (const rel of FRONTEND_SCRIPTS.slice(0, -1)) {
    const modSrc = fs.readFileSync(path.join(PUBLIC_DIR, rel), 'utf8');
    vm.runInContext(modSrc, ctx, { filename: `public/${rel}` });
  }
  const src = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  const instrumented = `${src}
;globalThis.__TEST_HOOKS__ = {
  renderMedia,
  updateStandbyPill,
  pollStatus,
  startHubSse,
  stopHubSse,
  handleAuthTokenUpdated,
  saveLocalToken,
  clearLocalToken,
  loadNote,
  resolveMediaCoverUrl,
  revokeCoverBlob,
  buildDemoStatus,
  coverBlobState,
  COVER_RETRY_COOLDOWN_MS,
  getLoadedCoverVer: () => loadedCoverVer,
  setLoadedCoverVer: (v) => { loadedCoverVer = v; },
  getLastMedia: () => lastMedia,
  setLastMedia: (v) => { lastMedia = v; },
  getConsecutivePollFails: () => consecutivePollFails,
  setConsecutivePollFails: (v) => { consecutivePollFails = v; },
  getLocalAuthToken: () => localAuthToken,
  setLocalAuthToken: (v) => { localAuthToken = v; }
};
`;

  vm.runInContext(instrumented, ctx, { filename: 'public/app.js' });
  // 清除首次加载触发的初始 fetch 记录，让各用例聚焦自身断言
  fetchCalls.length = 0;

  return {
    hooks: ctx.__TEST_HOOKS__,
    getEl,
    bodyEl,
    fetchCalls,
    createdBlobs,
    revokedBlobs,
    sseUrls,
    sseInstances,
    storageMap,
    setFetch(fn) { fetchHandler = fn; },
    advanceNow(ms) { nowMs += ms; },
    flushMicrotasks: async () => {
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    }
  };
}

test('前端状态机：封面 Blob 失败不锁死、清理黑胶旧背景、冷却后自愈重试且 URL 无明文 token', async () => {
  let coverShouldFail = true;
  const sb = createAppSandbox({
    initialToken: 'secret-cover-tok-99',
    fetchImpl: async (url) => {
      if (url.startsWith('./api/media/cover')) {
        if (coverShouldFail) return { ok: false, status: 500 };
        return { ok: true, status: 200, blob: async () => ({ size: 128, url }) };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
    }
  });

  const track1 = { active: true, playing: true, title: '夜曲', artist: '周杰伦', hasCover: true, coverVer: 101 };
  // 预置旧黑胶背景，验证失败分支必须主动清空
  sb.getEl('hmVinylLabel').style.backgroundImage = 'url("blob:stale-vinyl")';

  // 1. 首次拉取失败：不得锁死 loadedCoverVer，且清空黑胶旧背景与图片显示
  sb.hooks.renderMedia(track1);
  await sb.flushMicrotasks();

  assert.equal(sb.hooks.getLoadedCoverVer(), -1, '封面拉取失败后必须重置 loadedCoverVer 防止永久锁死');
  assert.equal(sb.getEl('npCoverImg').classList.contains('show'), false);
  assert.equal(sb.getEl('hmVinylLabel').style.backgroundImage, '', '封面失败分支必须清空黑胶中心旧背景');
  const coverCallsAfterFail = sb.fetchCalls.filter(c => c.url.startsWith('./api/media/cover'));
  assert.equal(coverCallsAfterFail.length, 1);
  assert.equal(coverCallsAfterFail[0].url.includes('token='), false, '封面请求 URL 不得拼接明文 token');
  assert.equal(coverCallsAfterFail[0].opts.headers['X-DeskHub-Token'], 'secret-cover-tok-99');

  // 2. 冷却期内（6s 内）同曲轮询受退避保护，不疯狂重试
  sb.advanceNow(2500);
  sb.hooks.renderMedia(track1);
  await sb.flushMicrotasks();
  assert.equal(sb.fetchCalls.filter(c => c.url.startsWith('./api/media/cover')).length, 1, '冷却期内同曲不应重复发封面请求');

  // 3. 冷却期过后且服务端恢复：主界面与待机悬浮胶囊均自愈拉通，且共享同一 Blob URL
  coverShouldFail = false;
  sb.advanceNow(sb.hooks.COVER_RETRY_COOLDOWN_MS + 100);
  sb.hooks.renderMedia(track1);
  await sb.flushMicrotasks();

  assert.equal(sb.fetchCalls.filter(c => c.url.startsWith('./api/media/cover')).length, 2, '冷却结束后应自动重试拉取封面');
  assert.equal(sb.createdBlobs.length, 1);
  const blobUrl1 = sb.createdBlobs[0].url;
  assert.equal(sb.getEl('npCoverImg').src, blobUrl1);
  assert.equal(sb.getEl('hmCoverImg').src, blobUrl1);
  assert.equal(sb.getEl('npCoverImg').classList.contains('show'), true);
  assert.equal(sb.getEl('hmVinylLabel').style.backgroundImage, `url("${blobUrl1}")`);

  // 待机悬浮胶囊复用同一 Blob URL，不再分裂也不重复请求
  sb.hooks.updateStandbyPill();
  await sb.flushMicrotasks();
  assert.equal(sb.getEl('sbCoverImg').src, blobUrl1);
  assert.equal(sb.getEl('sbCoverImg').classList.contains('show'), true);
  assert.equal(sb.fetchCalls.filter(c => c.url.startsWith('./api/media/cover')).length, 2);

  // 4. 切歌时释放旧 Blob URL；切到无封面曲目时彻底清空黑胶背景并 revoke
  const track2 = { active: true, playing: true, title: '晴天', artist: '周杰伦', hasCover: true, coverVer: 102 };
  sb.hooks.renderMedia(track2);
  await sb.flushMicrotasks();
  assert.equal(sb.createdBlobs.length, 2);
  assert.ok(sb.revokedBlobs.includes(blobUrl1), '切歌拉取新封面后必须 revoke 旧 Blob URL 防内存泄漏');

  const blobUrl2 = sb.createdBlobs[1].url;
  sb.hooks.renderMedia({ active: true, playing: true, title: '纯音乐', artist: '', hasCover: false, coverVer: 0 });
  await sb.flushMicrotasks();
  assert.ok(sb.revokedBlobs.includes(blobUrl2), '无封面曲目必须 revoke 既有 Blob URL');
  assert.equal(sb.getEl('hmVinylLabel').style.backgroundImage, '', '无封面曲目必须清空黑胶中心旧背景');
});

test('前端状态机：pollStatus 诚实区分 401 未配对、503 Fail-Closed 熔断、200 恢复与连续真离线', async () => {
  let mode = '401';
  const sb = createAppSandbox({
    fetchImpl: async (url) => {
      if (url === './api/status') {
        if (mode === '401') return { ok: false, status: 401, json: async () => ({ ok: false, authError: true }) };
        if (mode === '503-fc') return { ok: false, status: 503, json: async () => ({ ok: false, failClosed: true, msg: '口令文件损坏' }) };
        if (mode === '200') return { ok: true, status: 200, json: async () => sb.hooks.buildDemoStatus() };
        throw new Error('ECONNREFUSED');
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }
  });

  // 1. 401：亮琥珀色 auth-locked，绝不标红点或 host-offline
  await sb.hooks.pollStatus();
  assert.equal(sb.getEl('connDot').classList.contains('auth-locked'), true);
  assert.equal(sb.getEl('connDot').classList.contains('offline'), false);
  assert.equal(sb.bodyEl.classList.contains('host-offline'), false);
  assert.equal(sb.hooks.getConsecutivePollFails(), 0);

  // 2. 503 Fail-Closed：亮琥珀色 auth-locked + 明确熔断 title，绝不谎报主机离线
  mode = '503-fc';
  await sb.hooks.pollStatus();
  assert.equal(sb.getEl('connDot').classList.contains('auth-locked'), true);
  assert.equal(sb.getEl('connDot').classList.contains('offline'), false);
  assert.equal(sb.bodyEl.classList.contains('host-offline'), false);
  assert.match(sb.getEl('connDot').title, /熔断|Fail-Closed/);

  // 3. 200 恢复：清除 auth-locked 与 offline
  mode = '200';
  await sb.hooks.pollStatus();
  assert.equal(sb.getEl('connDot').classList.contains('auth-locked'), false);
  assert.equal(sb.getEl('connDot').classList.contains('offline'), false);
  assert.equal(sb.getEl('connDot').title, '');

  // 4. 连续 4 次真实网络异常：才标记 host-offline 与红点
  mode = 'network-error';
  for (let i = 0; i < 4; i++) {
    await sb.hooks.pollStatus();
  }
  assert.equal(sb.hooks.getConsecutivePollFails(), 4);
  assert.equal(sb.getEl('connDot').classList.contains('offline'), true);
  assert.equal(sb.bodyEl.classList.contains('host-offline'), true);
});

test('前端状态机：handleAuthTokenUpdated 撤销旧封面/清空冷却并携带新口令重载 loadNote 与封面', async () => {
  const sb = createAppSandbox({
    initialToken: 'old-tok',
    fetchImpl: async (url, opts) => {
      const sentTok = opts && opts.headers ? opts.headers['X-DeskHub-Token'] : '';
      if (url.startsWith('./api/media/cover')) {
        if (sentTok !== 'new-tok') return { ok: false, status: 401 };
        return { ok: true, status: 200, blob: async () => ({ size: 64 }) };
      }
      if (url === './api/notes') {
        return { ok: true, status: 200, json: async () => ({ ok: true, text: 'hello' }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [], unreadCount: 0, host: {}, media: { active: false } }) };
    }
  });

  const track = { active: true, playing: true, title: '稻香', artist: '周杰伦', hasCover: true, coverVer: 500 };
  // 旧口令拉封面返回 401 并进入失败冷却
  sb.hooks.renderMedia(track);
  await sb.flushMicrotasks();
  assert.equal(sb.hooks.getLoadedCoverVer(), -1);
  assert.equal(sb.createdBlobs.length, 0);

  // 保存新口令：即使还在 6s 冷却期内，revokeCoverBlob 必须清空失败冷却并立刻携带新口令重载
  sb.getEl('cfgAuthToken').value = 'new-tok';
  sb.hooks.saveLocalToken();
  await sb.flushMicrotasks();

  const noteCall = sb.fetchCalls.find(c => c.url === './api/notes');
  assert.ok(noteCall, '更新口令后应触发 loadNote');
  assert.equal(noteCall.opts.headers['X-DeskHub-Token'], 'new-tok', 'loadNote 必须携带 X-DeskHub-Token 鉴权头');

  // 立刻再次渲染同一首 track（未推进时间），必须无视旧口令的失败冷却直接拉通
  sb.hooks.renderMedia(track);
  await sb.flushMicrotasks();
  assert.equal(sb.createdBlobs.length, 1, '口令更新后应立即绕过旧冷却拉通同一封面');
  assert.equal(sb.getEl('npCoverImg').classList.contains('show'), true);
});
