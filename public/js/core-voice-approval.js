// =========================================================================
// Desk Core · 具身审批浮卡、L1 浏览器认证 TTS 播报、快速上手向导与审计日志
// 从 core-addon.js 拆出，保持零构建、单文件高内聚
// =========================================================================

'use strict';

(function () {
  let activeBrowserAsk = null;
  let askCountdownTimer = null;
  let activeBrowserAudio = null;
  let activeBrowserAudioUrl = '';
  let pendingBlockedTtsText = '';
  let browserTtsPlaySeq = 0;
  let getLatestCoreFn = () => null;

  function el(id) { return document.getElementById(id); }
  function getFetcher() { return typeof apiFetch === 'function' ? apiFetch : fetch; }

  function stopBrowserAudio() {
    if (activeBrowserAudio) {
      try { activeBrowserAudio.pause(); } catch (_) {}
      activeBrowserAudio = null;
    }
    if (activeBrowserAudioUrl) {
      try { URL.revokeObjectURL(activeBrowserAudioUrl); } catch (_) {}
      activeBrowserAudioUrl = '';
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try { window.speechSynthesis.cancel(); } catch (_) {}
    }
  }

  function showAudioUnlockBanner(blockedText) {
    if (blockedText) pendingBlockedTtsText = blockedText;
    const banner = el('audioUnlockBanner');
    if (banner) banner.style.display = 'inline-flex';
  }

  function hideAudioUnlockBanner() {
    const banner = el('audioUnlockBanner');
    if (banner) banner.style.display = 'none';
  }

  function speakWithWebSpeechFallback(text) {
    try {
      if (typeof window === 'undefined' || !window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') return false;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text || ''));
      u.lang = 'zh-CN';
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function playBrowserTts(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    const mySeq = ++browserTtsPlaySeq;
    try {
      stopBrowserAudio();
      if (typeof Audio === 'undefined') {
        speakWithWebSpeechFallback(clean);
        return;
      }
      const res = await getFetcher()('./api/tts/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clean })
      });
      if (mySeq !== browserTtsPlaySeq) return;
      if (!res.ok) {
        speakWithWebSpeechFallback(clean);
        return;
      }
      const blob = await res.blob();
      if (mySeq !== browserTtsPlaySeq) return;
      if (!blob || !blob.size) {
        speakWithWebSpeechFallback(clean);
        return;
      }
      stopBrowserAudio();
      const objUrl = URL.createObjectURL(blob);
      activeBrowserAudioUrl = objUrl;
      const audio = new Audio(objUrl);
      activeBrowserAudio = audio;
      audio.onended = () => { if (activeBrowserAudio === audio) stopBrowserAudio(); };
      audio.onerror = () => {
        if (activeBrowserAudio === audio) stopBrowserAudio();
        if (mySeq === browserTtsPlaySeq) speakWithWebSpeechFallback(clean);
      };
      try {
        await audio.play();
        if (mySeq !== browserTtsPlaySeq) { stopBrowserAudio(); return; }
        pendingBlockedTtsText = '';
        hideAudioUnlockBanner();
      } catch (playErr) {
        if (activeBrowserAudio === audio) stopBrowserAudio();
        if (mySeq === browserTtsPlaySeq && playErr && (playErr.name === 'NotAllowedError' || /notallowed|interact|autoplay/i.test(String(playErr.message || '')))) {
          showAudioUnlockBanner(clean);
        }
      }
    } catch (_) {
      if (mySeq === browserTtsPlaySeq) speakWithWebSpeechFallback(clean);
    }
  }

  window.unlockBrowserAudio = async function (playSample) {
    hideAudioUnlockBanner();
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) {
        const ctx = new AC();
        if (ctx.state === 'suspended') await ctx.resume();
        try { ctx.close(); } catch (_) {}
      }
    } catch (_) {}
    const replayText = pendingBlockedTtsText || (playSample ? '浏览器语音播报已解锁，Desk Core 已就绪。' : '');
    pendingBlockedTtsText = '';
    if (el('btnQsUnlockAudio')) el('btnQsUnlockAudio').textContent = '✅ 语音已解锁';
    if (replayText) {
      await playBrowserTts(replayText);
    }
    if (typeof showToast === 'function') showToast('🔊 浏览器语音播报已解锁');
  };

  function buildQuickstartMcpJson() {
    const origin = (typeof location !== 'undefined' && /^https?:/.test(location.origin)) ? location.origin : 'http://127.0.0.1:8890';
    return JSON.stringify({
      mcpServers: {
        'desk-core': {
          command: 'node',
          args: ['/path/to/desk-core/mcp/server.js'],
          env: {
            DESK_CORE_URL: origin,
            DESK_CORE_TOKEN: '<查看 data/auth-token 或你的 DESK_CORE_TOKEN>'
          }
        }
      }
    }, null, 2);
  }

  window.openQuickstartModal = function () {
    const pre = el('qsMcpSnippet');
    if (pre) pre.textContent = buildQuickstartMcpJson();
    if (el('modalCore')) el('modalCore').classList.remove('open');
    if (typeof openModal === 'function') openModal('modalQuickstart');
    else if (el('modalQuickstart')) el('modalQuickstart').classList.add('open');
  };

  window.dismissQuickstart = function (closeModalToo) {
    try { localStorage.setItem('deskCore_onboardingDone', '1'); } catch (_) {}
    const b = el('coreQuickstartBanner');
    if (b) b.style.display = 'none';
    if (closeModalToo) {
      if (typeof closeModal === 'function') closeModal('modalQuickstart');
      else if (el('modalQuickstart')) el('modalQuickstart').classList.remove('open');
    }
  };

  window.copyQuickstartMcpJson = async function () {
    const txt = buildQuickstartMcpJson();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(txt);
        if (typeof showToast === 'function') showToast('📋 已复制 MCP JSON 配置');
        return;
      }
    } catch (_) {}
    if (typeof showToast === 'function') showToast('请手动选中上方 JSON 复制');
  };

  window.triggerQuickstartDemoAsk = async function () {
    if (typeof closeModal === 'function') closeModal('modalQuickstart');
    else if (el('modalQuickstart')) el('modalQuickstart').classList.remove('open');
    try {
      const res = await getFetcher()('./api/voice/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: '确认批准 Desk Core 首次具身审批测试吗？',
          kind: 'confirm',
          riskLevel: 'low',
          timeoutSec: 25,
          source: 'Quickstart',
          wait: false
        })
      });
      const d = await res.json();
      if (d && d.ok) {
        if (typeof showToast === 'function') showToast('⚡ 已触发测试审批卡片，请点击下方确认或拒绝');
      } else {
        if (typeof showToast === 'function') showToast((d && d.msg) || '触发测试失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('触发测试审批失败');
    }
  };

  function hideAskApprovalCard() {
    activeBrowserAsk = null;
    if (askCountdownTimer) {
      clearInterval(askCountdownTimer);
      askCountdownTimer = null;
    }
    const card = el('askApprovalCard');
    if (card) card.classList.remove('show', 'high-risk');
    const aura = el('voiceAura');
    const latestCore = getLatestCoreFn();
    if (aura && (!latestCore || !latestCore.voice || latestCore.voice.state === 'idle')) {
      aura.classList.remove('show', 'state-reminder', 'state-asking');
    }
  }

  function renderAskApprovalCard(ask) {
    const card = el('askApprovalCard');
    if (!card || !ask || !ask.askId) return;
    const isNew = !activeBrowserAsk || activeBrowserAsk.askId !== ask.askId;
    activeBrowserAsk = ask;
    const isConfirm = ask.kind === 'confirm';
    const isHigh = ask.riskLevel === 'high';
    card.classList.toggle('high-risk', isHigh);
    if (el('askCardSource')) el('askCardSource').textContent = ask.source || 'AI Agent';
    if (el('askCardBadge')) el('askCardBadge').textContent = isConfirm ? '🎛️ 确认审批' : '💬 开放提问';
    if (el('askCardRisk')) el('askCardRisk').style.display = isHigh ? 'inline-flex' : 'none';
    if (el('askCardPrompt')) el('askCardPrompt').textContent = ask.prompt || '';
    if (el('askCardHint')) {
      el('askCardHint').textContent = isConfirm
        ? (isHigh ? '🛡️ 高风险操作：已禁止裸旋钮一键批准，请触摸确认或由主人声纹口头答复' : '🎛️ 可短按物理旋钮批准 / 长按拒绝，或直接点击下方按钮')
        : '🎙️ 可直接口头回答，或在下方输入框打字回复';
    }
    if (el('askCardConfirmActions')) el('askCardConfirmActions').style.display = isConfirm ? 'flex' : 'none';
    if (el('askCardOpenActions')) el('askCardOpenActions').style.display = isConfirm ? 'none' : 'flex';
    if (isNew && el('askCardInput')) el('askCardInput').value = '';
    if (typeof exitStandby === 'function') exitStandby();
    card.classList.add('show');

    const totalMs = Math.max(5000, ((Number(ask.timeoutSec) || 20) + 20) * 1000);
    const expiresAt = Number(ask.expiresAt) || (Date.now() + totalMs);
    const tick = () => {
      const leftMs = Math.max(0, expiresAt - Date.now());
      const ratio = Math.max(0, Math.min(1, leftMs / totalMs));
      if (el('askCardTimer')) el('askCardTimer').textContent = `${Math.ceil(leftMs / 1000)}s`;
      if (el('askCardProgress')) el('askCardProgress').style.transform = `scaleX(${ratio.toFixed(4)})`;
      if (leftMs <= 0) hideAskApprovalCard();
    };
    if (askCountdownTimer) clearInterval(askCountdownTimer);
    tick();
    askCountdownTimer = setInterval(tick, 250);
  }

  window.submitBrowserAskDecision = async function (approved) {
    if (!activeBrowserAsk || !activeBrowserAsk.askId) return;
    const askId = activeBrowserAsk.askId;
    const browserNonce = activeBrowserAsk.browserNonce || '';
    try {
      const res = await getFetcher()('./api/voice/ask/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          askId,
          browserNonce,
          answered: !!approved,
          approved: !!approved,
          inputMethod: 'browser',
          text: approved ? '已在桌面浏览器确认批准' : '',
          reason: approved ? 'browser_confirm' : 'browser_reject'
        })
      });
      if (res.ok) {
        hideAskApprovalCard();
        stopBrowserAudio();
        if (typeof showToast === 'function') showToast(approved ? '✅ 已确认批准' : '❌ 已拒绝该请求');
      } else {
        const err = await res.json().catch(() => ({}));
        if (typeof showToast === 'function') showToast(err.msg || '操作失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('提交审批结果失败');
    }
  };

  window.submitBrowserAskText = async function () {
    if (!activeBrowserAsk || !activeBrowserAsk.askId) return;
    const inp = el('askCardInput');
    const txt = String((inp && inp.value) || '').trim();
    if (!txt) {
      if (typeof showToast === 'function') showToast('请先输入回复内容');
      return;
    }
    const askId = activeBrowserAsk.askId;
    const browserNonce = activeBrowserAsk.browserNonce || '';
    try {
      const res = await getFetcher()('./api/voice/ask/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          askId,
          browserNonce,
          answered: true,
          inputMethod: 'browser',
          text: txt,
          reason: 'browser_reply'
        })
      });
      if (res.ok) {
        hideAskApprovalCard();
        stopBrowserAudio();
        if (typeof showToast === 'function') showToast('📤 回复已送达 Agent');
      } else {
        const err = await res.json().catch(() => ({}));
        if (typeof showToast === 'function') showToast(err.msg || '发送回复失败');
      }
    } catch (_) {
      if (typeof showToast === 'function') showToast('发送回复失败');
    }
  };

  window.loadCoreAuditLog = async function () {
    const box = el('coreAuditList');
    if (!box) return;
    box.textContent = '加载中…';
    try {
      const res = await getFetcher()('./api/audit-log?limit=20');
      const data = await res.json();
      const items = Array.isArray(data && data.items) ? data.items : [];
      box.textContent = '';
      if (!items.length) {
        box.textContent = '暂无审批或拦截记录';
        return;
      }
      for (const item of items) {
        const row = document.createElement('div');
        row.className = 'core-audit-row';
        const main = document.createElement('span');
        main.className = 'core-audit-main';
        const icon = item.approved === true ? '✅' : (item.approved === false || /reject|block/.test(item.reason || '') ? '❌' : '📝');
        main.textContent = `${icon} [${item.source || item.type}] ${item.prompt || item.reason || ''}`;
        const meta = document.createElement('span');
        meta.className = 'core-audit-meta';
        const tm = new Date(item.ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        meta.textContent = `${item.inputMethod || item.reason || ''} · ${tm}`;
        row.appendChild(main);
        row.appendChild(meta);
        box.appendChild(row);
      }
    } catch (_) {
      box.textContent = '加载失败，请确认已配对口令';
    }
  };

  window.toggleCoreAuditPanel = function () {
    const panel = el('coreAuditPanel');
    if (!panel) return;
    const willShow = panel.style.display === 'none';
    panel.style.display = willShow ? 'block' : 'none';
    if (willShow) window.loadCoreAuditLog();
  };

  window.DeskCoreApproval = {
    stopBrowserAudio,
    playBrowserTts,
    hideAskApprovalCard,
    renderAskApprovalCard,
    setLatestCoreGetter(fn) {
      if (typeof fn === 'function') getLatestCoreFn = fn;
    }
  };
})();
