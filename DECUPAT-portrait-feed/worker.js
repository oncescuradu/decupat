importScripts('themes.js', 'player.js', 'native-recorder.js', 'capture-geometry.js');

let starting = false;
const downloadRefs = new Map();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const setState = (message, busy = false, extra = {}) =>
  chrome.storage.local.set({ state: { message, busy, ...extra } });

async function setCaptureProgress(tabId, label, current, total, phase = 'capturing') {
  await chrome.storage.local.set({ captureProgress: { tabId, label, current, total, phase, updatedAt: Date.now() } });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: phase === 'error' ? '#B83B45' : '#304B60' }).catch(() => {});
  await chrome.action.setBadgeText({ tabId, text: phase === 'error' ? '!' : current >= total ? '✓' : `${current}/${total}` }).catch(() => {});
}
async function clearCaptureProgress(tabId) {
  await chrome.storage.local.remove('captureProgress');
  await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
}

async function inject(tabId, func, args = []) {
  const [entry] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  const result = entry?.result;
  if (!result || result.error) {
    throw Error(result?.error || 'The page did not respond. Reload it and try again.');
  }
  return result;
}

const player = (tabId, action, options = {}) => inject(tabId, inspectPlayer, [action, options]);
const recorder = (tabId, action, options = {}) => inject(tabId, nativeRecorder, [action, options]);
const embeddedRecorder = async (tabId, action, options = {}) => {
  let result;
  try { result = await chrome.tabs.sendMessage(tabId, { target: 'decupat-embedded-video', action, options }); }
  catch { throw Error('The YouTube player is still loading. Press Play and try again.'); }
  if (!result || result.error) throw Error(result?.error || 'The embedded player did not respond. Reload the video in Studio.');
  return result;
};
const sessionRecorder = (state, action, options = {}) =>
  state?.embedded ? embeddedRecorder(state.tabId, action, options) : recorder(state.tabId, action, options);

async function openStudioTab(moduleName = 'capture', extraPayload = null) {
  const baseUrl = chrome.runtime.getURL('studio.html');
  const existing = await chrome.tabs.query({ url: `${baseUrl}*` });
  const hash = moduleName ? `#${encodeURIComponent(moduleName)}` : '';
  const queuePayload = async () => {
    if (extraPayload) await chrome.storage.local.set({ pendingStudioPayload: { ...extraPayload, ts: Date.now() } });
  };

  if (existing.length > 0) {
    const tab = existing[0];
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    let response;
    try {
      response = await chrome.tabs.sendMessage(tab.id, {
        target: 'studio', type: 'navigate', module: moduleName, payload: extraPayload
      });
    } catch {
      // A closed, crashed, or still-loading Studio may not have a message receiver.
      // Open a fresh tab without replacing the user's existing workspace.
      await queuePayload();
      const created = await chrome.tabs.create({ url: `${baseUrl}${hash}` });
      return { tabId: created.id, reused: false, recovered: true };
    }
    if (!response?.ok) throw Error(response?.error || 'Studio did not acknowledge the request.');
    return { tabId: tab.id, reused: true };
  }

  await queuePayload();
  const created = await chrome.tabs.create({ url: `${baseUrl}${hash}` });
  return { tabId: created.id, reused: false };
}

const youtubeEmbedRuleId = tabId => 1000000 + tabId;
async function prepareYouTubeEmbed(tabId) {
  const scriptId = 'decupat-youtube-embed-bridge';
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [scriptId] });
  if (!registered.length) {
    await chrome.scripting.registerContentScripts([{
      id: scriptId,
      matches: ['https://www.youtube.com/embed/*'],
      js: ['player.js', 'native-recorder.js', 'embedded-video-bridge.js'],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: false
    }]);
  }
  const ruleId = youtubeEmbedRuleId(tabId);
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [{
      id: ruleId,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'Referer', operation: 'set', value: `https://decupat.${chrome.runtime.id}/` }]
      },
      condition: {
        urlFilter: '|https://www.youtube.com/embed/',
        resourceTypes: ['sub_frame'],
        tabIds: [tabId]
      }
    }]
  });
  return { ready: true };
}
chrome.tabs.onRemoved.addListener(tabId => {
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [youtubeEmbedRuleId(tabId)] }).catch(() => {});
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && !changeInfo.url.startsWith(chrome.runtime.getURL('studio.html'))) {
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [youtubeEmbedRuleId(tabId)] }).catch(() => {});
  }
});


// --- ELVEN SILVER Floating Bar (On-Page Shadow DOM Overlay + Post Capture & Video Popovers) ---
async function toggleFloatingBar(tab, forceShow = false) {
  if (!tab?.id) throw Error('No active tab available.');
  if (tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) {
    throw Error('Floating Bar cannot be shown on browser internal pages.');
  }

  const activeTabId = tab.id;
  const { studioTheme = 'elven-silver' } = await chrome.storage.local.get('studioTheme');
  const themeName = studioTheme === 'system' ? 'elven-silver' : (DECUPAT_THEMES[studioTheme] ? studioTheme : 'elven-silver');
  return inject(tab.id, (tabId, initialTheme, palettes, keepOpen) => {
    try {
      const HOST_ID = '__decupat-floating-bar-host';
      const existing = document.getElementById(HOST_ID);
      if (existing) {
        if (keepOpen) return { visible: true };
        if (globalThis.__decupatBarThemeListener) chrome.storage.onChanged.removeListener(globalThis.__decupatBarThemeListener);
        delete globalThis.__decupatBarThemeListener;
        existing.remove();
        return { visible: false };
      }

      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute(
        'style',
        'position:fixed !important;left:50% !important;bottom:22px !important;transform:translateX(-50%) !important;z-index:2147483647 !important;display:block !important;visibility:visible !important;opacity:1 !important;pointer-events:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;'
      );

      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
      <style>
        :host { display: block; }
        .wrap {
          position: relative;
          display: flex;
          flex-direction: column;
          align-items: center;
          font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
          user-select: none;
        }
        /* Contextual Elven Silver Popover */
        .popover {
          position: absolute;
          bottom: calc(100% + 14px);
          width: 248px;
          padding: 14px;
          border-radius: 16px;
          background: linear-gradient(160deg, rgba(28, 34, 43, 0.96), rgba(16, 20, 26, 0.98));
          border: 1px solid rgba(214, 224, 238, 0.34);
          box-shadow: 0 18px 42px rgba(0, 0, 0, 0.48), inset 0 1px 0 rgba(255, 255, 255, 0.16);
          backdrop-filter: blur(14px);
          color: #F1F5F9;
          box-sizing: border-box;
        }
        .popover::after {
          content: "";
          position: absolute;
          bottom: -7px;
          left: var(--arrow-left, 50%);
          transform: translateX(-50%) rotate(45deg);
          width: 12px;
          height: 12px;
          background: #131820;
          border-right: 1px solid rgba(214, 224, 238, 0.34);
          border-bottom: 1px solid rgba(214, 224, 238, 0.34);
        }
        .popover[hidden] { display: none; }
        .pop-head {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 14px;
          font-weight: 600;
          color: #F8FAFC;
          margin: 0 0 12px;
          padding: 0 2px;
        }
        .opt-stack {
          display: flex;
          flex-direction: column;
          gap: 7px;
          margin-bottom: 12px;
        }
        .opt-btn {
          width: 100%;
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 9px 12px;
          border-radius: 10px;
          border: 1px solid rgba(203, 213, 225, 0.18);
          background: rgba(255, 255, 255, 0.04);
          color: #E2E8F0;
          font: 500 13px/1.2 "Inter", "Segoe UI", system-ui, sans-serif;
          cursor: pointer;
          text-align: left;
          transition: all 140ms ease;
        }
        .opt-btn:hover {
          background: rgba(255, 255, 255, 0.09);
          border-color: rgba(226, 232, 240, 0.35);
        }
        .opt-btn[aria-pressed="true"] {
          background: linear-gradient(180deg, #E8EEF5 0%, #B8C5D6 100%);
          color: #0F172A;
          border-color: rgba(255, 255, 255, 0.75);
          font-weight: 600;
          box-shadow: 0 2px 10px rgba(203, 213, 225, 0.22);
        }
        .silver-cta {
          width: 100%;
          height: 38px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          border-radius: 9999px;
          border: 1px solid rgba(255, 255, 255, 0.72);
          background: linear-gradient(180deg, #EEF3F8 0%, #BCC9D9 100%);
          color: #0F172A;
          font: 600 13px/1 "Inter", "Segoe UI", system-ui, sans-serif;
          cursor: pointer;
          box-shadow: 0 4px 16px rgba(203, 213, 225, 0.25);
          transition: filter 140ms ease;
        }
        .silver-cta:hover { filter: brightness(1.05); }
        .silver-cta:disabled { opacity: 0.55; cursor: default; }

        /* Video Popover Timecode Fields */
        .vid-field {
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 6px;
          margin-bottom: 10px;
        }
        .vid-field label {
          font-size: 12px;
          font-weight: 500;
          color: #CBD5E1;
        }
        .vid-field input {
          width: 100%;
          box-sizing: border-box;
          padding: 9px 12px;
          border-radius: 9999px;
          border: 1px solid rgba(203, 213, 225, 0.22);
          background: rgba(10, 13, 18, 0.78);
          color: #F8FAFC;
          font: 600 15px/1 "IBM Plex Mono", Consolas, monospace;
          text-align: center;
          outline: none;
        }
        .vid-field input:focus {
          border-color: #DCE6F2;
          box-shadow: 0 0 0 2px rgba(220, 230, 242, 0.22);
        }
        .vid-msg {
          font-size: 11px;
          color: #94A3B8;
          text-align: center;
          margin: 8px 0 0;
          min-height: 14px;
        }

        /* Main Elven Silver Floating Bar */
        .bar {
          display: flex;
          align-items: center;
          height: 48px;
          padding: 4px 6px 4px 14px;
          gap: 6px;
          border-radius: 9999px;
          background: linear-gradient(180deg, rgba(30, 36, 46, 0.94) 0%, rgba(16, 20, 27, 0.97) 100%);
          border: 1px solid rgba(214, 224, 238, 0.36);
          box-shadow: 0 12px 34px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.18);
          backdrop-filter: blur(14px);
          box-sizing: border-box;
        }
        .brand {
          color: #F1F5F9;
          font-family: "Sora", "Space Grotesk", "Segoe UI", sans-serif;
          font-size: 13px;
          font-weight: 700;
          letter-spacing: 1px;
          padding-right: 4px;
          white-space: nowrap;
        }
        .sep {
          width: 1px;
          height: 22px;
          background: rgba(214, 224, 238, 0.22);
          flex-shrink: 0;
        }
        .actions {
          display: flex;
          align-items: center;
          gap: 4px;
        }
        .nav-btn {
          height: 36px;
          border-radius: 9999px;
          border: 1px solid rgba(203, 213, 225, 0.16);
          background: rgba(255, 255, 255, 0.04);
          color: #E2E8F0;
          font: 500 13px/1 "Inter", "Segoe UI", system-ui, sans-serif;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          padding: 0 13px;
          cursor: pointer;
          white-space: nowrap;
          transition: all 140ms ease;
        }
        .nav-btn:hover {
          background: rgba(255, 255, 255, 0.1);
          color: #FFFFFF;
        }
        .nav-btn[aria-pressed="true"] {
          background: linear-gradient(180deg, #EEF3F8 0%, #B8C5D6 100%);
          color: #0F172A;
          border-color: rgba(255, 255, 255, 0.8);
          font-weight: 600;
          box-shadow: 0 0 14px rgba(214, 224, 238, 0.35);
        }
        .close-btn {
          width: 32px;
          height: 32px;
          border-radius: 9999px;
          border: 1px solid rgba(203, 213, 225, 0.2);
          background: rgba(255, 255, 255, 0.05);
          color: #CBD5E1;
          display: grid;
          place-items: center;
          cursor: pointer;
          font-size: 14px;
          line-height: 1;
        }
        .close-btn:hover {
          background: rgba(255, 255, 255, 0.14);
          color: #FFFFFF;
        }
        svg {
          width: 14px;
          height: 14px;
          flex-shrink: 0;
          stroke: currentColor;
          fill: none;
          stroke-width: 2;
          stroke-linecap: round;
          stroke-linejoin: round;
        }
        @media (max-width: 540px) {
          .bar { padding: 4px 6px 4px 10px; gap: 4px; }
          .brand { font-size: 11px; }
          .nav-btn { padding: 0 9px; font-size: 12px; gap: 4px; }
        }
        @media (prefers-reduced-motion: reduce) {
          *, *::before, *::after { transition: none !important; }
        }
      </style>

      <div class="wrap">
        <!-- Post Capture Popover -->
        <div id="pop-capture" class="popover" style="--arrow-left: 36%;" hidden>
          <div class="opt-stack" role="group" aria-label="Post capture mode">
            <button class="opt-btn" data-cmode="article" aria-pressed="true" type="button">
              <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="7" y1="8" x2="17" y2="8"/><line x1="7" y1="12" x2="17" y2="12"/><line x1="7" y1="16" x2="13" y2="16"/></svg>
              <span>Articles</span>
            </button>
            <button class="opt-btn" data-cmode="image" aria-pressed="false" type="button">
              <svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
              <span>Image Only</span>
            </button>
            <button class="opt-btn" data-cmode="full" aria-pressed="false" type="button">
              <svg viewBox="0 0 24 24"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
              <span>Social Post</span>
            </button>
          </div>
          <button id="btn-cap-clip" class="silver-cta" type="button">
            <svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
            <span>Clip</span>
          </button>
        </div>

        <!-- Video Clip Popover (Elven Silver) -->
        <div id="pop-video" class="popover" style="--arrow-left: 50%;" hidden>
          <div class="vid-field">
            <label for="fb-vid-start">Start Time</label>
            <input id="fb-vid-start" value="00:00:00" maxlength="8" placeholder="00:00:00" autocomplete="off" spellcheck="false">
          </div>
          <div class="vid-field">
            <label for="fb-vid-end">End Time</label>
            <input id="fb-vid-end" value="00:00:30" maxlength="8" placeholder="00:00:30" autocomplete="off" spellcheck="false">
          </div>
          <button id="btn-vid-clip" class="silver-cta" type="button">
            <svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>
            <span>Clip</span>
          </button>
          <div id="fb-vid-msg" class="vid-msg"></div>
        </div>

        <!-- Main Toolbar -->
        <div class="bar" role="toolbar" aria-label="DECUPAT Floating Bar">
          <div class="brand">DECUPAT</div>
          <div class="sep" aria-hidden="true"></div>
          <div class="actions">
            <button class="nav-btn" data-act="capture" aria-pressed="false" type="button">
              <svg viewBox="0 0 24 24"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/></svg>
              <span>Capture</span>
            </button>
            <button class="nav-btn" data-act="video" aria-pressed="false" type="button">
              <svg viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>
              <span>Video</span>
            </button>
            <button class="nav-btn" data-act="brand" aria-pressed="false" type="button">
              <svg viewBox="0 0 24 24"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>
              <span>Brand</span>
            </button>
          </div>
          <div class="sep" aria-hidden="true"></div>
          <button id="fb-close" class="close-btn" type="button" aria-label="Close Floating Bar">✕</button>
        </div>
      </div>
    `;

    const themeStyle = document.createElement('style');
    themeStyle.textContent = `
      .popover { background: linear-gradient(180deg, var(--dc-panel-start), var(--dc-panel-end)); border-color: var(--dc-border); color: var(--dc-bar-text); box-shadow: 0 14px 38px rgba(0,0,0,.46), 0 0 22px var(--dc-glow); }
      .pop-head, .vid-field label { color: var(--dc-bar-text); }
      .bar { background: linear-gradient(180deg, var(--dc-bar-start), var(--dc-bar-end)); border-color: var(--dc-border); box-shadow: 0 12px 34px rgba(0,0,0,.45), 0 0 18px var(--dc-glow), inset 0 1px 0 rgba(255,255,255,.16); }
      .brand, .nav-btn, .close-btn { color: var(--dc-bar-text); }
      .sep { background: var(--dc-border); opacity: .7; }
      .nav-btn { border-color: var(--dc-border); }
      .nav-btn[aria-pressed="true"], .opt-btn[aria-pressed="true"], .silver-cta { background: linear-gradient(180deg, var(--dc-active-start), var(--dc-active-end)); color: var(--dc-active-text); border-color: var(--dc-active-start); box-shadow: 0 0 16px var(--dc-glow); }
      .vid-field input { border-color: var(--dc-border); color: var(--dc-bar-text); }
      .vid-field input:focus { border-color: var(--dc-primary); box-shadow: 0 0 0 2px var(--dc-glow); }
      .bar { height: 49px; padding: 5px 7px 5px 13px; border-radius: 15px; background: var(--dc-bar-end); box-shadow: 0 10px 28px rgba(0,0,0,.28); }
      .brand { font-size: 12px; letter-spacing: .09em; }
      .nav-btn { height: 35px; border-radius: 9px; background: transparent; font-weight: 600; }
      .nav-btn[aria-pressed="true"] { background: var(--dc-active-end); box-shadow: none; }
      .close-btn { border-radius: 9px; }
      .popover { border-radius: 15px; background: var(--dc-panel-end); box-shadow: 0 12px 30px rgba(0,0,0,.28); }
      .opt-btn, .silver-cta, .vid-field input { border-radius: 9px; }
      /* Flat, theme-aware surfaces shared with Creative Studio. */
      .bar { height: 52px; padding: 6px; gap: 5px; border-radius: 16px; background: var(--dc-surface); border: 1px solid var(--dc-border); box-shadow: 0 8px 32px rgba(0,0,0,.2); }
      .brand { color: var(--dc-ink); letter-spacing:.05em; padding: 0 8px 0 6px; font-weight:800; }
      .brand::before { content:''; display:inline-block; width:8px; height:8px; margin-right:6px; border-radius:3px; background:var(--dc-primary); }
      .sep { background:var(--dc-border); }
      .nav-btn, .close-btn { color:var(--dc-ink); border:1px solid transparent; background:transparent; }
      .nav-btn:hover, .close-btn:hover { color:var(--dc-ink); background:var(--dc-canvas); }
      .nav-btn[aria-pressed="true"] { color:var(--dc-primary-hover); background:color-mix(in srgb,var(--dc-primary) 16%,var(--dc-surface)); border-color:transparent; }
      .popover { background:var(--dc-surface); border:1px solid var(--dc-border); color:var(--dc-ink); box-shadow:0 10px 32px rgba(0,0,0,.2); }
      .popover::after { background:var(--dc-surface); border-color:var(--dc-border); }
      .opt-btn { background:var(--dc-canvas); color:var(--dc-ink); border-color:var(--dc-border); }
      .opt-btn:hover { background:color-mix(in srgb,var(--dc-primary) 10%,var(--dc-surface)); border-color:var(--dc-primary); }
      .opt-btn[aria-pressed="true"] { background:color-mix(in srgb,var(--dc-primary) 17%,var(--dc-surface)); color:var(--dc-ink); border-color:var(--dc-primary); box-shadow:none; }
      .silver-cta { background:var(--dc-active-end); color:var(--dc-active-text); border-color:transparent; box-shadow:none; }
      .vid-field label, .pop-head { color:var(--dc-ink); }
      .vid-field input { background:var(--dc-canvas); color:var(--dc-ink); border-color:var(--dc-border); }
      .vid-msg { color:var(--dc-muted); }
      @media (max-width: 410px) { .bar { gap:2px; } .brand { font-size:10px; padding:0 3px; } .brand::before { display:none; } .nav-btn { padding:0 6px; font-size:11px; } .actions { gap:0; } }

    `;
    shadow.append(themeStyle);

    const applyTheme = name => {
      const p = palettes[name] || palettes['elven-silver'];
      const vars = { primary:p.primary, surface:p.surface, canvas:p.canvas, ink:p.ink, muted:p.muted, 'primary-hover':p.primaryHover, 'bar-start':p.barStart, 'bar-end':p.barEnd, 'panel-start':p.barStart, 'panel-end':p.barEnd, 'active-start':p.activeStart, 'active-end':p.activeEnd, 'active-text':p.activeText, 'bar-text':p.barText, border:p.border, glow:p.glow };
      for (const [key, value] of Object.entries(vars)) host.style.setProperty(`--dc-${key}`, value);
      host.dataset.theme = name;
    };
    applyTheme(initialTheme);
    const themeListener = (changes, area) => {
      if (area !== 'local' || !changes.studioTheme) return;
      const next = changes.studioTheme.newValue;
      applyTheme(next === 'system' || !palettes[next] ? 'elven-silver' : next);
    };
    globalThis.__decupatBarThemeListener = themeListener;
    chrome.storage.onChanged.addListener(themeListener);

    const navBtns = [...shadow.querySelectorAll('.nav-btn')];
    const popCapture = shadow.getElementById('pop-capture');
    const popVideo = shadow.getElementById('pop-video');
    const capOpts = [...shadow.querySelectorAll('#pop-capture .opt-btn')];
    const vidMsg = shadow.getElementById('fb-vid-msg');
    let selectedCaptureMode = 'article';
    let openPopover = null;

    function setNavActive(act) {
      navBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.act === act)));
    }
    function closePopovers() {
      popCapture.hidden = true;
      popVideo.hidden = true;
      openPopover = null;
      setNavActive(null);
    }

    capOpts.forEach(b => {
      b.addEventListener('click', () => {
        selectedCaptureMode = b.dataset.cmode;
        capOpts.forEach(x => x.setAttribute('aria-pressed', String(x === b)));
      });
    });

    shadow.getElementById('btn-cap-clip').addEventListener('click', () => {
      closePopovers();
      chrome.runtime.sendMessage(selectedCaptureMode === 'article'
        ? { target: 'worker', type: 'pickArticle' }
        : { target: 'worker', type: 'extractPost', captureMode: selectedCaptureMode });
    });

    const parseHMS = v => {
      const m = (v || '').trim().match(/^(\d{2}):([0-5]\d):([0-5]\d)$/);
      return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
    };

    shadow.getElementById('btn-vid-clip').addEventListener('click', async () => {
      const start = parseHMS(shadow.getElementById('fb-vid-start').value);
      const end = parseHMS(shadow.getElementById('fb-vid-end').value);
      if (start === null || end === null || end <= start) {
        vidMsg.textContent = 'Use valid HH:MM:SS (End > Start).';
        return;
      }
      vidMsg.textContent = 'Starting clip recording…';
      try {
        const res = await chrome.runtime.sendMessage({
          target: 'worker',
          type: 'start',
          tabId,
          mode: 'range',
          start,
          end,
          duration: end - start,
          filename: ''
        });
        if (res?.error) vidMsg.textContent = res.error;
        else vidMsg.textContent = 'Recording clip…';
      } catch (e) {
        vidMsg.textContent = e.message || 'Could not start recording.';
      }
    });

    navBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.act;
        if (act === 'capture') {
          if (openPopover === 'capture') { closePopovers(); return; }
          popVideo.hidden = true;
          popCapture.hidden = false;
          openPopover = 'capture';
          setNavActive('capture');
        } else if (act === 'video') {
          if (openPopover === 'video') { closePopovers(); return; }
          popCapture.hidden = true;
          popVideo.hidden = false;
          openPopover = 'video';
          setNavActive('video');
          // Pre-fill Start Time with current video time if a <video> is playing
          const v = document.querySelector('video');
          if (v && Number.isFinite(v.currentTime)) {
            const fmt = s => {
              const n = Math.max(0, Math.floor(s));
              return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(x => String(x).padStart(2, '0')).join(':');
            };
            shadow.getElementById('fb-vid-start').value = fmt(v.currentTime);
            shadow.getElementById('fb-vid-end').value = fmt(v.currentTime + 30);
          }
        } else if (act === 'brand') {
          closePopovers();
          chrome.runtime.sendMessage({ target: 'worker', type: 'openStudio', module: 'branding' });
        }
      });
    });

    shadow.getElementById('fb-close').addEventListener('click', () => {
      chrome.storage.onChanged.removeListener(themeListener);
      delete globalThis.__decupatBarThemeListener;
      host.remove();
    });
    (document.body || document.documentElement).append(host);
    return { visible: true };
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }, [activeTabId, themeName, DECUPAT_THEMES, forceShow]);
}

async function quickCaptureTab(tab, articleData = null) {
  if (!tab?.id || !tab.windowId) throw Error('No active tab available for capture.');
  if (tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) {
    throw Error('Browser internal pages cannot be captured.');
  }

  const metrics = await inject(tab.id, () => {
    const doc = document.documentElement;
    const body = document.body;
    const totalHeight = Math.max(
      doc.scrollHeight, body ? body.scrollHeight : 0,
      doc.offsetHeight, body ? body.offsetHeight : 0,
      window.innerHeight
    );
    return {
      origX: window.scrollX,
      origY: window.scrollY,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      totalHeight,
      dpr: window.devicePixelRatio || 1
    };
  });

  const maxCanvasCssHeight = Math.floor(16000 / Math.max(1, metrics.dpr));
  const targetHeight = Math.min(metrics.totalHeight, maxCanvasCssHeight);
  const vh = Math.max(1, metrics.viewportHeight);
  const overlap = Math.min(240, Math.floor(vh * .3));
  const step = Math.max(1, vh - overlap);
  const positions = [];
  for (let y = 0; y < targetHeight; y += step) {
    positions.push(Math.min(y, Math.max(0, targetHeight - vh)));
    if (positions.length >= 32) break;
  }
  const uniquePositions = [...new Set(positions)];
  const slices = [];
  const progressLabel = articleData ? 'Capturing article page' : 'Capturing full page';
  await setCaptureProgress(tab.id, progressLabel, 0, uniquePositions.length);

  try {
    for (let i = 0; i < uniquePositions.length; i++) {
      const targetY = uniquePositions[i];
      const actualY = await inject(tab.id, (y, hideFixed) => {
        if (hideFixed) {
          if (!globalThis.__decupatHiddenFixed) globalThis.__decupatHiddenFixed = [];
          for (const el of document.querySelectorAll('*')) {
            const st = getComputedStyle(el);
            if ((st.position === 'fixed' || st.position === 'sticky') && el.style.visibility !== 'hidden') {
              globalThis.__decupatHiddenFixed.push([el, el.style.visibility]);
              el.style.visibility = 'hidden';
            }
          }
        }
        window.scrollTo({ top: y, left: 0, behavior: 'instant' });
        return { y: window.scrollY };
      }, [targetY, i > 0]);

      await sleep(i === 0 ? 120 : 560);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      slices.push({ dataUrl, y: actualY.y });
      await setCaptureProgress(tab.id, progressLabel, i + 1, uniquePositions.length);
    }
  } catch (error) {
    await setCaptureProgress(tab.id, error.message || 'Capture failed', 0, uniquePositions.length, 'error');
    throw error;
  } finally {
    await inject(tab.id, (ox, oy) => {
      if (globalThis.__decupatHiddenFixed) {
        for (const [el, prev] of globalThis.__decupatHiddenFixed) el.style.visibility = prev;
        delete globalThis.__decupatHiddenFixed;
      }
      window.scrollTo({ top: oy, left: ox, behavior: 'instant' });
      return { ok: true };
    }, [metrics.origX, metrics.origY]).catch(() => {});
  }

  const payload = {
    type: 'quick-screenshot',
    articleCapture: !!articleData,
    articleData,
    slices,
    viewportWidth: metrics.viewportWidth,
    viewportHeight: metrics.viewportHeight,
    totalHeight: targetHeight,
    dpr: metrics.dpr,
    truncated: metrics.totalHeight > targetHeight,
    sourceUrl: tab.url || '',
    sourceTitle: tab.title || 'Untitled capture',
    capturedAt: new Date().toISOString()
  };

  try {
    await chrome.storage.local.set({ captureProgress: { tabId: tab.id, label: 'Opening Studio…', current: uniquePositions.length, total: uniquePositions.length, phase: 'preparing', updatedAt: Date.now() } });
    await openStudioTab(articleData ? 'article' : 'capture', payload);
  } finally {
    await clearCaptureProgress(tab.id);
  }
  return { ok: true, slices: slices.length };
}

async function extractArticleFromTab(tab, usePickedTarget = false, openReader = true) {
  if (!tab?.id) throw Error('No active tab available.');
  if (tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) {
    throw Error('Cannot extract article from browser internal pages.');
  }
  const article = await inject(tab.id, (usePickedTarget) => {
    const cleanText = value => String(value || '').replace(/\u00ad/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const absoluteUrl = value => { try { return new URL(String(value || ''), location.href).href; } catch { return ''; } };
    const getMeta = selector => cleanText(document.querySelector(selector)?.getAttribute('content'));
    const EXCLUDED = [
      'nav', 'header', 'footer', 'aside', 'form', 'dialog', '[role="navigation"]', '[role="complementary"]',
      '[aria-label*="comment" i]', '[class*="comment" i]', '[id*="comment" i]',
      '[class*="related" i]', '[id*="related" i]', '[class*="recommend" i]', '[id*="recommend" i]',
      '[class*="newsletter" i]', '[class*="subscribe" i]', '[class*="paywall" i]',
      '[class*="advert" i]', '[id*="advert" i]', '[class*="promo" i]', '[class*="social-share" i]',
      '[class*="sidebar" i]', '[class*="breadcrumb" i]', '[class*="cookie" i]'
    ].join(',');
    const NOISE_TEXT = /^(?:advertisement|publicitate|read more|citește și|citeste si|related articles?|recommended|newsletter|subscribe|abonare|share this|follow us|comentarii|comments?)\b/i;

    function findArticleJsonLd() {
      const found = [];
      const visit = value => {
        if (!value || typeof value !== 'object') return;
        if (Array.isArray(value)) { value.forEach(visit); return; }
        const type = Array.isArray(value['@type']) ? value['@type'].join(' ') : value['@type'];
        if (/\b(?:Article|NewsArticle|ReportageNewsArticle|BlogPosting|TechArticle)\b/i.test(String(type || ''))) found.push(value);
        if (value['@graph']) visit(value['@graph']);
      };
      for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
        try { visit(JSON.parse(script.textContent)); } catch {}
      }
      return found.sort((a, b) => cleanText(b.articleBody).length - cleanText(a.articleBody).length)[0] || {};
    }

    const structured = findArticleJsonLd();
    const structuredAuthor = Array.isArray(structured.author)
      ? structured.author.map(item => typeof item === 'string' ? item : item?.name).filter(Boolean).join(', ')
      : typeof structured.author === 'string' ? structured.author : structured.author?.name;
    const structuredImage = Array.isArray(structured.image)
      ? (typeof structured.image[0] === 'string' ? structured.image[0] : structured.image[0]?.url)
      : typeof structured.image === 'string' ? structured.image : structured.image?.url;

    const title = cleanText(
      document.querySelector('main h1, article h1, h1')?.innerText
      || structured.headline
      || getMeta('meta[property="og:title"]')
      || getMeta('meta[name="twitter:title"]')
      || document.title
    );
    const subtitle = cleanText(structured.description || getMeta('meta[property="og:description"]') || getMeta('meta[name="description"]'));
    const publication = cleanText(
      structured.publisher?.name
      || getMeta('meta[property="og:site_name"]')
      || document.querySelector('[itemprop="publisher"]')?.innerText
      || location.hostname.replace(/^www\./, '')
    );
    const author = cleanText(
      structuredAuthor
      || getMeta('meta[name="author"]')
      || getMeta('meta[property="article:author"]')
      || document.querySelector('[rel="author"], [itemprop="author"], [class*="byline" i], [class*="author" i]')?.innerText
    ).replace(/^by\s+/i, '');
    const date = cleanText(
      structured.datePublished
      || getMeta('meta[property="article:published_time"]')
      || document.querySelector('time[datetime]')?.getAttribute('datetime')
      || document.querySelector('time')?.innerText
    );
    const canonical = document.querySelector('link[rel="canonical"]')?.href || location.href;

    const selectors = [
      '[itemprop="articleBody"]', '[data-testid*="article-body" i]', '[data-component="text-block"]',
      '[class*="article-body" i]', '[class*="article-content" i]', '[class*="story-body" i]',
      '[class*="entry-content" i]', '[class*="post-content" i]', '.available-content', '.body.markup', 'article', 'main', '[role="main"]'
    ];
    const candidates = [...new Set(selectors.flatMap(selector => [...document.querySelectorAll(selector)]))];

    function excluded(element) {
      const blocked = element.closest(EXCLUDED);
      return !!(blocked && blocked !== element.ownerDocument.body && !blocked.matches('article, main, [role="main"], [itemprop="articleBody"]'));
    }

    function scoreContainer(element) {
      if (!element || excluded(element)) return -Infinity;
      const paragraphs = [...element.querySelectorAll('p')].filter(node => !excluded(node));
      const paragraphText = paragraphs.map(node => cleanText(node.innerText)).filter(text => text.length >= 30);
      const textLength = paragraphText.reduce((sum, text) => sum + text.length, 0);
      const fallbackLength = cleanText(element.innerText).length;
      if (textLength < 120 && fallbackLength < 120) return -Infinity;
      const linkLength = [...element.querySelectorAll('a')].filter(node => !excluded(node)).reduce((sum, node) => sum + cleanText(node.innerText).length, 0);
      const identity = `${element.tagName} ${element.id || ''} ${element.className || ''} ${element.getAttribute('itemprop') || ''}`;
      const preferred = /ARTICLE|articleBody|article-body|article-content|story-body|entry-content|post-content/i.test(identity);
      const noisy = /comment|related|recommend|sidebar|footer|header|nav|promo|advert/i.test(identity);
      const linkDensity = linkLength / Math.max(1, textLength);
      return Math.min(Math.max(textLength, fallbackLength * .65), 60000) + paragraphText.length * 180 + (preferred ? 5000 : 0) - (noisy ? 8000 : 0) - linkDensity * textLength * 2.4;
    }

    const pickedContainer = usePickedTarget && globalThis.__decupatArticleTarget?.isConnected
      ? globalThis.__decupatArticleTarget
      : null;
    const container = pickedContainer
      || candidates.map(element => ({ element, score: scoreContainer(element) }))
        .sort((a, b) => b.score - a.score)[0]?.element
      || document.querySelector('article, main, [role="main"]')
      || document.body;

    function bestImageUrl(image) {
      const srcset = image.getAttribute('srcset') || image.getAttribute('data-srcset') || '';
      const srcsetUrl = srcset.split(',').map(part => {
        const bits = part.trim().split(/\s+/);
        const weight = parseInt(bits[1], 10) || 0;
        return { url: bits[0], weight };
      }).filter(item => /^https?:/i.test(item.url)).sort((a, b) => b.weight - a.weight)[0]?.url;
      return absoluteUrl(srcsetUrl || image.currentSrc || image.src || image.getAttribute('data-src') || '');
    }

    const blocks = [];
    const seenText = new Set();
    const seenImages = new Set();
    let totalText = 0;
    for (const element of container.querySelectorAll('h2, h3, p, blockquote, pre, li, img')) {
      if (blocks.length >= 260 || excluded(element)) continue;
      if (element.tagName === 'P' && element.closest('blockquote, li')) continue;
      if (element.tagName === 'IMG') {
        const url = bestImageUrl(element);
        const identity = `${element.alt || ''} ${element.className || ''} ${url}`;
        const width = element.naturalWidth || Number(element.getAttribute('width')) || element.width || 0;
        const height = element.naturalHeight || Number(element.getAttribute('height')) || element.height || 0;
        if (!/^https?:/i.test(url) || seenImages.has(url) || /logo|avatar|icon|emoji|badge|pixel|tracking|advert/i.test(identity)) continue;
        if ((width && width < 240) || (height && height < 140)) continue;
        seenImages.add(url);
        const caption = cleanText(element.closest('figure')?.querySelector('figcaption')?.innerText);
        const r = element.getBoundingClientRect();
        const origin = container.getBoundingClientRect();
        blocks.push({ type: 'image', url, alt: cleanText(element.alt), caption, width, height,
          bounds: { x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height } });
        continue;
      }
      const text = cleanText(element.innerText);
      const minLength = /^H[23]$/.test(element.tagName) ? 5 : element.tagName === 'LI' ? 8 : 20;
      const key = text.toLocaleLowerCase();
      if (text.length < minLength || text === title || NOISE_TEXT.test(text) || seenText.has(key)) continue;
      seenText.add(key);
      totalText += text.length;
      if (totalText > 65000) break;
      const tag = element.tagName.toLowerCase();
      blocks.push({ type: 'text', tag, text });
    }

    const structuredBody = cleanText(structured.articleBody);
    const extractedTextLength = blocks.filter(block => block.type === 'text').reduce((sum, block) => sum + block.text.length, 0);
    if (extractedTextLength < 120 && !structuredBody) {
      const fallbackLines = cleanText(container.innerText).split(/\n+/).map(cleanText)
        .filter(text => text.length >= 35 && text !== title && !NOISE_TEXT.test(text));
      blocks.splice(0, blocks.length, ...[...new Set(fallbackLines)].slice(0, 120).map(text => ({ type: 'text', tag: 'p', text })));
    }
    if (structuredBody.length > 500 && extractedTextLength < Math.min(700, structuredBody.length * 0.35)) {
      const sentences = structuredBody.split(/(?<=[.!?])\s+(?=[A-ZĂÂÎȘȚ])/);
      const chunks = [];
      let buffer = '';
      for (const sentence of sentences) {
        if (buffer && `${buffer} ${sentence}`.length > 900) { chunks.push(buffer); buffer = sentence; }
        else buffer = buffer ? `${buffer} ${sentence}` : sentence;
      }
      if (buffer) chunks.push(buffer);
      blocks.splice(0, blocks.length, ...chunks.slice(0, 120).map(text => ({ type: 'text', tag: 'p', text })));
    }

    const paragraphs = blocks.filter(block => block.type === 'text').map(({ tag, text }) => ({ tag, text }));
    const images = blocks.filter(block => block.type === 'image').map(block => block.url);
    const leadImage = absoluteUrl(structuredImage || getMeta('meta[property="og:image"]') || images[0] || '');
    const wordCount = paragraphs.reduce((sum, paragraph) => sum + paragraph.text.split(/\s+/).filter(Boolean).length, 0);

    return {
      type: 'article-extract',
      publication,
      title,
      subtitle,
      author,
      date,
      leadImage,
      paragraphs,
      images,
      blocks,
      wordCount,
      readingMinutes: Math.max(1, Math.ceil(wordCount / 220)),
      sourceUrl: canonical,
      capturedAt: new Date().toISOString()
    };
  }, [usePickedTarget]);

  if (usePickedTarget) {
    await inject(tab.id, () => { delete globalThis.__decupatArticleTarget; return { ok: true }; }).catch(() => {});
  }

  if (openReader) await openStudioTab('article', article);
  return { ok: true, article };
}

async function startArticlePicker(tab) {
  if (!tab?.id) throw Error('No active tab available.');
  if (/^(?:chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
    throw Error('Cannot inspect browser internal pages.');
  }

  await inject(tab.id, () => {
    if (globalThis.__decupatCleanupArticlePicker) globalThis.__decupatCleanupArticlePicker();
    delete globalThis.__decupatArticleTarget;

    const overlay = document.createElement('div');
    const badge = document.createElement('div');
    Object.assign(overlay.style, {
      position: 'fixed', zIndex: '2147483646', pointerEvents: 'none', display: 'none',
      border: '3px solid #C94B52', borderRadius: '8px', background: 'rgba(201,75,82,.08)',
      boxShadow: '0 0 0 2px rgba(255,255,255,.8), 0 8px 30px rgba(0,0,0,.25)'
    });
    Object.assign(badge.style, {
      position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)',
      zIndex: '2147483647', pointerEvents: 'auto', padding: '8px 12px', borderRadius: '8px',
      background: '#2B2F36', color: '#FFFFFF', border: '1px solid #C94B52',
      boxShadow: '0 6px 20px rgba(0,0,0,.3)', font: '600 12px "Segoe UI", system-ui, sans-serif',
      maxWidth: 'min(96vw, 560px)', boxSizing: 'border-box'
    });
    badge.innerHTML = `<div id="dc-article-status">DECUPAT: Hover article · click to capture · Shift+click entire page</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px;font:11px system-ui">
        <span>Adjust edges (px):</span>
        ${['top', 'right', 'bottom', 'left'].map(edge => `<label style="display:flex;align-items:center;gap:3px">${edge[0].toUpperCase()}<input data-edge="${edge}" type="number" value="0" step="20" title="Signed offset for ${edge} edge" style="width:57px;padding:3px;border-radius:5px;border:1px solid #8290a0;background:#101820;color:#fff;font:11px system-ui"></label>`).join('')}
        <button id="dc-article-reset" type="button" style="padding:4px 7px;border-radius:5px;border:1px solid #8290a0;background:#101820;color:#fff;cursor:pointer">Reset</button>
      </div><div style="font:10px system-ui;color:#cbd5e1;margin-top:4px">Top − adds the title · Right − removes the sidebar · Bottom − cuts recommendations</div>`;
    document.documentElement.append(overlay, badge);

    const selectors = [
      '[itemprop="articleBody"]', '[data-testid*="article-body" i]', '[data-component="text-block"]',
      '[class*="article-body" i]', '[class*="article-content" i]', '[class*="story-body" i]',
      '[class*="entry-content" i]', '[class*="post-content" i]', '.available-content', '.body.markup', 'article', 'main', '[role="main"]'
    ];
    const selectorList = selectors.join(',');

    function score(element) {
      if (!element || element === document.body || element === document.documentElement) return -Infinity;
      const rect = element.getBoundingClientRect();
      if (rect.width < 280 || rect.height < 80) return -Infinity;
      const paragraphs = [...element.querySelectorAll('p')].map(node => (node.innerText || '').trim()).filter(text => text.length >= 25);
      const textLength = paragraphs.reduce((sum, text) => sum + text.length, 0);
      const fallbackLength = (element.innerText || '').trim().length;
      if (textLength < 100 && fallbackLength < 140) return -Infinity;
      const linkLength = [...element.querySelectorAll('a')].reduce((sum, node) => sum + (node.innerText || '').trim().length, 0);
      const identity = `${element.tagName} ${element.id || ''} ${element.className || ''} ${element.getAttribute('itemprop') || ''}`;
      const preferred = /ARTICLE|articleBody|article-body|article-content|story-body|entry-content|post-content/i.test(identity);
      const noisy = /comment|related|recommend|sidebar|footer|header|nav|promo|advert/i.test(identity);
      const nextArticles = Math.max(0, element.querySelectorAll('h1').length - 1);
      const sidebars = element.querySelectorAll('aside, [class*="sidebar" i]').length;
      return Math.min(Math.max(textLength, fallbackLength * .65), 60000) + paragraphs.length * 180 + (preferred ? 5000 : 0)
        - (noisy ? 9000 : 0) - linkLength * 2.4 - nextArticles * 14000 - sidebars * 4500
        - (rect.width > innerWidth * .85 ? 5000 : 0);
    }

    function resolve(element) {
      const candidates = [];
      const add = node => { if (node && !candidates.includes(node)) candidates.push(node); };
      for (const selector of selectors) add(element.closest(selector));
      let current = element;
      for (let depth = 0; current && current !== document.body && depth < 14; depth += 1) {
        if (current.matches?.(selectorList) || current.querySelectorAll?.('p').length >= 2 || (current.innerText || '').trim().length >= 300) add(current);
        current = current.parentElement;
      }
      const viable = candidates.map(node => ({ node, score: score(node) })).filter(item => Number.isFinite(item.score));
      const focused = viable.filter(item => item.node.matches('[itemprop="articleBody"], [data-testid*="article-body" i], [class*="article-body" i], [class*="article-content" i], [class*="story-body" i], [class*="entry-content" i], [class*="post-content" i]'));
      const narrow = viable.filter(item => item.node.getBoundingClientRect().width <= innerWidth * .82);
      const articles = narrow.filter(item => item.node.matches('article'));
      const pool = focused.length ? focused : articles.length ? articles : narrow.length ? narrow : viable;
      return pool.sort((a, b) => b.score - a.score)[0]?.node || null;
    }

    let target = null;
    let raf = 0;
    let pointerX = 0;
    let pointerY = 0;
    let locked = false;
    const edges = { top: 0, right: 0, bottom: 0, left: 0 };
    function captureRect(selected) {
      const body = selected.getBoundingClientRect();
      const headingsInside = [...selected.querySelectorAll('h1')].map(node => node.getBoundingClientRect())
        .filter(rect => rect.width > 100 && Math.max(0, Math.min(rect.right, body.right) - Math.max(rect.left, body.left)) >= Math.min(rect.width, body.width) * .55)
        .sort((a, b) => a.top - b.top);
      const nextHeading = headingsInside.length > 1 ? headingsInside[1] : null;
      const bodyBottom = nextHeading && nextHeading.top > body.top + 500 ? Math.min(body.bottom, nextHeading.top - 20) : body.bottom;
      const heading = [...document.querySelectorAll('h1')]
        .map(node => node.getBoundingClientRect())
        .filter(rect => rect.width > 100 && rect.top <= body.top && body.top - rect.bottom < 1600
          && Math.max(0, Math.min(rect.right, body.right) - Math.max(rect.left, body.left)) >= Math.min(rect.width, body.width) * .55)
        .sort((a, b) => b.bottom - a.bottom)[0];
      if (!heading) return { left: body.left, top: body.top, width: body.width, height: bodyBottom - body.top };
      const left = Math.max(0, Math.min(body.left, heading.left));
      const right = Math.min(innerWidth, Math.max(body.right, heading.right));
      return { left, top: heading.top, width: right - left, height: bodyBottom - heading.top };
    }
    function adjustedRect(base) {
      const left = Math.max(0, base.left + edges.left);
      const top = Math.max(-window.scrollY, base.top + edges.top);
      const right = Math.min(innerWidth, base.left + base.width + edges.right);
      const bottom = Math.min(document.documentElement.scrollHeight - window.scrollY, base.top + base.height + edges.bottom);
      return { left, top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
    }
    function showSelection(selected) {
      const rect = adjustedRect(captureRect(selected));
      const left = Math.max(0, rect.left);
      const top = Math.max(0, rect.top);
      const right = Math.min(innerWidth, rect.left + rect.width);
      const bottom = Math.min(innerHeight, rect.top + rect.height);
      overlay.style.display = right > left && bottom > top ? 'block' : 'none';
      overlay.style.left = `${left}px`;
      overlay.style.top = `${top}px`;
      overlay.style.width = `${Math.max(0, right - left)}px`;
      overlay.style.height = `${Math.max(0, bottom - top)}px`;
      badge.querySelector('#dc-article-status').textContent = `DECUPAT: ${Math.round(rect.width)} × ${Math.round(rect.height)} · click article to capture · Shift+click full page`;
      return rect;
    }
    badge.querySelectorAll('input[data-edge]').forEach(input => input.addEventListener('input', () => {
      edges[input.dataset.edge] = Number(input.value) || 0;
      locked = true;
      if (target) showSelection(target);
    }));
    badge.querySelector('#dc-article-reset').addEventListener('click', event => {
      event.stopPropagation();
      for (const edge of Object.keys(edges)) edges[edge] = 0;
      badge.querySelectorAll('input[data-edge]').forEach(input => { input.value = 0; });
      locked = false;
      if (target) showSelection(target);
    });
    const update = () => {
      raf = 0;
      const element = document.elementFromPoint(pointerX, pointerY);
      if (!element || element === overlay || badge.contains(element)) return;
      target = resolve(element);
      if (!target) { overlay.style.display = 'none'; return; }
      showSelection(target);
    };
    const onMove = event => {
      if (locked || badge.contains(event.target)) return;
      pointerX = event.clientX; pointerY = event.clientY;
      if (!raf) raf = requestAnimationFrame(update);
    };
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      if (raf) cancelAnimationFrame(raf);
      overlay.remove(); badge.remove();
      delete globalThis.__decupatCleanupArticlePicker;
    };
    const onClick = event => {
      if (badge.contains(event.target)) return;
      const selected = locked ? target : resolve(event.target) || target;
      if (!selected) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      globalThis.__decupatArticleTarget = selected;
      globalThis.__decupatPostTarget = selected;
      const rect = adjustedRect(captureRect(selected));
      const bodyRect = selected.getBoundingClientRect();
      const info = {
        type: 'social-post', articleCapture: true, fullPage: event.shiftKey, captureMode: 'native',
        captureOffsetX: event.shiftKey ? bodyRect.left + window.scrollX : bodyRect.left - rect.left,
        captureOffsetY: event.shiftKey ? bodyRect.top + window.scrollY : bodyRect.top - rect.top,
        prevY: window.scrollY, sourceUrl: location.href, sourceTitle: document.title,
        postBox: {
          docTop: rect.top + window.scrollY,
          docLeft: Math.max(0, rect.left),
          width: Math.max(1, Math.min(window.innerWidth - Math.max(0, rect.left), rect.width)),
          height: Math.max(1, rect.height),
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        }
      };
      cleanup();
      chrome.runtime.sendMessage({ target: 'worker', type: 'capturePickedArticle', info });
    };
    const onKey = event => {
      if (event.key !== 'Escape') return;
      event.preventDefault(); cleanup();
    };

    globalThis.__decupatCleanupArticlePicker = cleanup;
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    return { ok: true };
  });

  return { ok: true };
}

async function startImagePicker(tab) {
  if (!tab?.id) throw Error('No active tab available.');
  return inject(tab.id, () => {
    if (globalThis.__decupatCleanupImagePicker) globalThis.__decupatCleanupImagePicker();
    const outline = document.createElement('div');
    const badge = document.createElement('div');
    Object.assign(outline.style, { position: 'fixed', zIndex: '2147483646', pointerEvents: 'none', border: '3px solid #C94B52', background: 'rgba(201,75,82,.08)', display: 'none', boxSizing: 'border-box' });
    Object.assign(badge.style, { position: 'fixed', zIndex: '2147483647', top: '12px', left: '50%', transform: 'translateX(-50%)', pointerEvents: 'none', padding: '8px 14px', borderRadius: '8px', background: '#292F36', color: '#fff', font: '600 13px system-ui' });
    badge.textContent = 'DECUPAT: Hover an image and click · Esc to cancel';
    document.documentElement.append(outline, badge);
    let selected = null;
    const findImage = event => {
      const node = document.elementFromPoint(event.clientX, event.clientY);
      const image = node?.closest('img') || (node?.tagName === 'PICTURE' ? node.querySelector('img') : null);
      const rect = image?.getBoundingClientRect();
      return rect && rect.width >= 80 && rect.height >= 80 ? image : null;
    };
    const onMove = event => {
      selected = findImage(event);
      outline.style.display = selected ? 'block' : 'none';
      if (!selected) return;
      const r = selected.getBoundingClientRect();
      Object.assign(outline.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    };
    const cleanup = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      outline.remove(); badge.remove();
      delete globalThis.__decupatCleanupImagePicker;
    };
    const onClick = event => {
      const image = findImage(event);
      if (!image) return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
      const r = image.getBoundingClientRect();
      globalThis.__decupatPostTarget = image;
      const info = { type: 'social-post', captureMode: 'image', prevY: window.scrollY, sourceUrl: location.href, sourceTitle: document.title,
        postBox: { docTop: r.top + window.scrollY, docLeft: Math.max(0, r.left), width: Math.max(1, Math.min(innerWidth - Math.max(0, r.left), r.width)), height: Math.max(1, r.height), viewportWidth: innerWidth, viewportHeight: innerHeight } };
      cleanup();
      chrome.runtime.sendMessage({ target: 'worker', type: 'capturePickedPost', info });
    };
    const onKey = event => { if (event.key === 'Escape') cleanup(); };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    globalThis.__decupatCleanupImagePicker = cleanup;
    return { ok: true };
  });
}

async function startPostPicker(tab, captureMode = "full") {
  if (!tab?.id || !tab.windowId) throw Error('No active tab available.');
  if (tab.url?.startsWith('chrome://') || tab.url?.startsWith('chrome-extension://')) {
    throw Error('Cannot inspect browser internal pages.');
  }

  const { defaultCaptureMargin = 3 } = await chrome.storage.local.get('defaultCaptureMargin');
  const initialMargin = [0, 3, 8, 16].includes(defaultCaptureMargin) ? defaultCaptureMargin : 3;
  await inject(tab.id, (captureMode, initialMargin) => {
    try {
      // Remove any previous picker instance
      if (globalThis.__decupatCleanupPicker) globalThis.__decupatCleanupPicker();

      const overlay = document.createElement('div');
      overlay.id = '__decupat-picker-overlay';
      Object.assign(overlay.style, {
        position: 'fixed',
        pointerEvents: 'none',
        zIndex: '2147483647',
        border: '3px solid #C94B52',
        background: 'rgba(201, 75, 82, 0.08)',
        boxSizing: 'border-box',
        display: 'none',
        transition: 'all 40ms linear'
      });

      const badge = document.createElement('div');
      Object.assign(badge.style, {
        position: 'fixed',
        top: '8px',
        right: '8px',
        zIndex: '2147483647',
        background: '#2B2F36',
        color: '#FFFFFF',
        font: '600 13px "Segoe UI", system-ui, sans-serif',
        padding: '8px 10px',
        borderRadius: '8px',
        border: '1px solid #C94B52',
        boxShadow: '0 6px 20px rgba(0,0,0,0.3)',
        maxWidth: 'calc(100vw - 24px)',
        maxHeight: '45vh',
        overflow: 'auto',
        pointerEvents: 'auto'
      });
      badge.id = '__decupat-picker-toolbar';
      badge.innerHTML = `<style>
        #__decupat-picker-toolbar { width: min(510px, calc(100vw - 24px)); box-sizing: border-box; }
        #__decupat-picker-toolbar * { box-sizing: border-box; font: 500 11px/1.25 "Segoe UI", system-ui, sans-serif; letter-spacing: normal; text-transform: none; }
        #__decupat-picker-toolbar .dc-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
        #__decupat-picker-toolbar .dc-title { font-weight:700; color:#fff; flex:1; min-width:160px; }
        #__decupat-picker-toolbar [data-dc-status] { color:#c4cbd4; font-size:10px; margin:3px 0 7px; }
        #__decupat-picker-toolbar button, #__decupat-picker-toolbar select, #__decupat-picker-toolbar input[type=number], #__decupat-picker-toolbar summary { color:#f6f8fa; background:#3a424d; border:1px solid #596575; border-radius:5px; padding:4px 7px; min-height:26px; width:auto; height:auto; margin:0; box-shadow:none; cursor:pointer; }
        #__decupat-picker-toolbar button:hover, #__decupat-picker-toolbar summary:hover { background:#4b5765; }
        #__decupat-picker-toolbar button[data-dc-apply] { background:#c94b52; border-color:#dc7780; color:white; font-weight:700; }
        #__decupat-picker-toolbar select { max-width:220px; }
        #__decupat-picker-toolbar input[type=number] { width:52px !important; cursor:text; }
        #__decupat-picker-toolbar input[type=checkbox] { appearance:auto; width:13px; height:13px; margin:0; vertical-align:middle; }
        #__decupat-picker-toolbar label { display:inline-flex; align-items:center; gap:4px; color:#e3e8ee; margin:0; }
        #__decupat-picker-toolbar details { position:relative; }
        #__decupat-picker-toolbar summary { list-style:none; display:block; }
        #__decupat-picker-toolbar summary::-webkit-details-marker { display:none; }
        #__decupat-picker-toolbar .dc-adjustments { display:flex; gap:6px; flex-wrap:wrap; align-items:center; padding-top:8px; }
        #__decupat-picker-toolbar [hidden] { display:none !important; }
      </style>
      <div class="dc-row"><span class="dc-title">DECUPAT · Capture post</span><button type="button" data-dc-apply>Capture</button><button type="button" data-dc-cancel>Cancel</button></div>
      <div data-dc-status>Hover over a post · Esc to cancel</div>
      <div class="dc-row"><label>Format <select data-dc-format><option value="auto">Auto Adapt Surface (1080 × Auto)</option>
              <option value="original">Original (Native Resolution)</option>
              <option value="gunmetal-square">Square + footer (1080 × 1440)</option>
              <option value="gunmetal-portrait">Portrait + footer (1080 × 1890)</option>
              <option value="ig-square">Instagram Square (1080 × 1080)</option>
              <option value="ig-portrait" selected>Instagram Portrait (1080 × 1350)</option>
              <option value="ig-stories">Instagram Stories (1080 × 1920)</option>
              <option value="ig-reels">Instagram Reels Cover (1080 × 1920)</option>
              <option value="tiktok">TikTok (1080 × 1920)</option>
              <option value="fb-stories">Facebook Stories (1080 × 1920)</option>
              <option value="li-square">LinkedIn Square (1200 × 1200)</option>
              <option value="li-land">LinkedIn Landscape (1200 × 627)</option>
              <option value="x-land">X Landscape (1600 × 900)</option>
              <option value="yt-thumb">YouTube Thumbnail (1280 × 720)</option>
              <option value="landscape-hd">Landscape (1920 × 1080)</option>
              <option value="custom">Custom Size</option></select></label>
        <label data-dc-custom hidden>W <input data-dc-width type="number" min="200" max="8192" value="1080"> H <input data-dc-height type="number" min="200" max="8192" value="1080"></label>
        <details><summary>Adjust frame ▾</summary><div class="dc-adjustments">
          <label>Margin <select data-dc-margin-preset><option value="0">0</option><option value="3" selected>3</option><option value="8">8</option><option value="16">16</option><option value="custom">Custom</option></select></label>
          <label><input data-dc-margin-linked type="checkbox" checked> Linked</label>
          <label>Top <input data-dc-margin="top" type="number" min="0" max="256" value="3"></label>
          <label>Right <input data-dc-margin="right" type="number" min="0" max="256" value="3"></label>
          <label>Bottom <input data-dc-margin="bottom" type="number" min="0" max="256" value="3"></label>
          <label>Left <input data-dc-margin="left" type="number" min="0" max="256" value="3"></label>
          <button type="button" data-dc-margin-reset>Reset margins</button>
          <button type="button" data-dc-move title="Drag to move the capture frame">Move frame</button>
          <button type="button" data-dc-reset>Reset frame</button>
        </div></details>
      </div>`;

      document.documentElement.append(overlay, badge);

      const POST_SELECTORS = [
        'article[data-testid="tweet"]',
        '[data-view-name="feed-full-update"]',
        '.fie-impression-container',
        '.feed-shared-update-v2',
        'div[data-urn*="activity"]',
        '[data-id^="urn:li:activity"]',
        '[data-pagelet^="FeedUnit_"]',
        '[data-pagelet*="FeedUnit"]',
        'shreddit-post',
        '[data-testid="post-container"]',
        '[data-testid="note"]',
        '[data-testid="feed-note"]',
        '[data-pressable-container="true"]',
        'ytd-backstage-post-renderer',
        '[data-testid^="postThreadItem-by-"]',
        '[data-testid="postThreadItem"]',
        'main article',
        '[role="article"]',
        'article'
      ];

      const PRIMARY_POST_SELECTOR = [
        'article[data-testid="tweet"]',
        '[data-view-name="feed-full-update"]',
        '.feed-shared-update-v2',
        '[data-urn*="urn:li:activity"]',
        '[data-id^="urn:li:activity"]',
        '[data-pagelet^="FeedUnit_"]',
        '[data-pagelet*="FeedUnit"]',
        'shreddit-post',
        '[data-testid="post-container"]',
        '[data-testid="note"]',
        '[data-testid="feed-note"]',
        '[data-testid^="postThreadItem-by-"]',
        'main article'
      ].join(',');

      const ENGAGEMENT_UNITS = '(?:likes?|reactions?|comments?|shares?|views?|reposts?|retweets?|upvotes?|replies?|quotes?|saves?|bookmarks?|aprecieri|reac(?:tions?|ții|tii)|comentarii|distribuiri|vizualiz(?:ări|ari)|redistribuiri)';
      const ENGAGEMENT_NUMBER = '(?:\\d[\\d.,\\s]*(?:[KkMmBb])?)';
      const engagementBeforeLabel = new RegExp(`${ENGAGEMENT_NUMBER}\\s*${ENGAGEMENT_UNITS}`, 'i');
      const engagementAfterLabel = new RegExp(`${ENGAGEMENT_UNITS}\\s*(?::|·|-)?\\s*${ENGAGEMENT_NUMBER}`, 'i');

      function reasonablePostRect(el) {
        if (!el || el === document.body || el === document.documentElement) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 240 && r.width <= window.innerWidth * 0.94 && r.height >= 90 && r.height <= 12000;
      }

      function countPrimaryPosts(el) {
        const nodes = [...el.querySelectorAll(PRIMARY_POST_SELECTOR)];
        if (el.matches(PRIMARY_POST_SELECTOR)) nodes.unshift(el);
        const unique = [...new Set(nodes)];
        return unique.filter(node => !unique.some(other => other !== node && other.contains(node))).length;
      }

      function engagementSignals(el) {
        const snippets = [(el.innerText || '').slice(-2500)];
        const labelled = [...el.querySelectorAll('[aria-label], [title]')].slice(-160);
        for (const node of labelled) {
          const aria = node.getAttribute('aria-label');
          const title = node.getAttribute('title');
          if (aria) snippets.push(aria);
          if (title) snippets.push(title);
        }
        const joined = snippets.join('\n');
        const numeric = engagementBeforeLabel.test(joined) || engagementAfterLabel.test(joined);
        const actions = /(?:like|react|comment|share|repost|send|aprecia|comenteaz|distribuie|trimite)/i.test(joined);
        return { numeric, actions };
      }

      function scorePostCandidate(el, platform) {
        if (!reasonablePostRect(el)) return -Infinity;
        const r = el.getBoundingClientRect();
        const signals = engagementSignals(el);
        const primaryCount = countPrimaryPosts(el);
        let score = Math.min(24, r.height / 90);
        if (signals.actions) score += 35;
        if (signals.numeric) score += 45;
        if (el.matches('[role="article"], article')) score += 18;
        if (primaryCount === 1) score += 30;
        else if (primaryCount > 1) score -= 140 * (primaryCount - 1);
        if (platform === 'linkedin') {
          if (el.matches('[data-view-name="feed-full-update"], .fie-impression-container')) score += 85;
          if (el.matches('.feed-shared-update-v2, [data-urn*="activity"], [data-id^="urn:li:activity"]')) score += 65;
        }
        if (platform === 'facebook') {
          if (el.matches('[data-pagelet^="FeedUnit_"], [data-pagelet*="FeedUnit"]')) score += 95;
          if (el.matches('[role="article"]')) score += 55;
        }
        if (platform === 'bluesky') {
          if (el.matches('[data-testid^="postThreadItem-by-"]')) score += 110;
          if (el.querySelector('[data-testid="replyBtn"], [data-testid="likeBtn"]')) score += 45;
        }
        if (platform === 'threads') {
          if (el.matches('[data-pressable-container="true"]')) score += 75;
          if (el.querySelector('a[href*="/post/"]')) score += 55;
        }
        if (platform === 'instagram') {
          if (el.matches('article, [role="article"]')) score += 95;
          if (el.querySelector('a[href*="/p/"], a[href*="/reel/"]')) score += 45;
          if (el.querySelector('video, img[decoding="auto"]')) score += 25;
        }
        return score;
      }

      function resolvePostElement(el) {
        if (!el || el === document.body || el === document.documentElement) return null;
        const hostname = location.hostname.replace(/^www\./, '').toLowerCase();
        const platform = hostname.includes('linkedin.com') ? 'linkedin'
          : hostname.includes('facebook.com') ? 'facebook'
            : hostname.includes('instagram.com') ? 'instagram'
              : hostname.includes('threads.net') || hostname.includes('threads.com') ? 'threads'
                : hostname.includes('bsky.app') || hostname.includes('bsky.social') ? 'bluesky'
                  : 'other';
        const candidates = [];
        const add = node => { if (node && !candidates.includes(node)) candidates.push(node); };

        // Start with all known post containers available from the hovered node.
        for (const sel of POST_SELECTORS) {
          add(el.closest(sel));
        }

        // Include ancestors so action/engagement siblings below the content can win.
        let cur = el;
        for (let depth = 0; cur && cur !== document.body && cur !== document.documentElement && depth < 16; depth++) {
          add(cur);
          cur = cur.parentElement;
        }

        const ranked = candidates
          .map((node, order) => ({ node, order, score: scorePostCandidate(node, platform) }))
          .filter(item => Number.isFinite(item.score))
          .sort((a, b) => b.score - a.score || b.order - a.order);
        return ranked[0]?.node || candidates.find(reasonablePostRect) || el;
      }

      let currentTarget = null;
      let frameLocked = false;
      const frameEdges = { top: 0, right: 0, bottom: 0, left: 0 };
      const frameMargins = { top: initialMargin, right: initialMargin, bottom: initialMargin, left: initialMargin };
      badge.querySelector('[data-dc-margin-preset]').value = String(initialMargin);
      badge.querySelectorAll('[data-dc-margin]').forEach(input => { input.value = initialMargin; });
      let resizeDrag = null;
      const handles = {};
      for (const [name, x, y, cursor] of [
        ['nw', 0, 0, 'nwse-resize'], ['n', 50, 0, 'ns-resize'], ['ne', 100, 0, 'nesw-resize'],
        ['e', 100, 50, 'ew-resize'], ['se', 100, 100, 'nwse-resize'], ['s', 50, 100, 'ns-resize'],
        ['sw', 0, 100, 'nesw-resize'], ['w', 0, 50, 'ew-resize']
      ]) {
        const handle = document.createElement('div');
        Object.assign(handle.style, { position: 'absolute', left: `${x}%`, top: `${y}%`, width: '14px', height: '14px',
          transform: 'translate(-50%,-50%)', background: '#fff', border: '2px solid #C94B52', borderRadius: '3px',
          boxSizing: 'border-box', pointerEvents: 'auto', cursor });
        handle.title = `Resize ${name.toUpperCase()}`;
        handle.addEventListener('pointerdown', event => {
          if (!currentTarget) return;
          event.preventDefault(); event.stopPropagation(); frameLocked = true;
          if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
          resizeDrag = { name, x: event.clientX, y: event.clientY, original: { ...frameEdges } };
        });
        overlay.append(handle); handles[name] = handle;
      }

      function postCaptureHeight(target, rect) {
        const candidates = [...target.querySelectorAll([
          '[role="article"]', '[data-testid*="comment" i]', '[data-view-name="feed-comment"]',
          '[data-view-name="comment"]', '[data-view-name*="reply" i]', '[aria-label*="comment by" i]',
          '.comments-comment-item', '.comments-comment-box', '.feed-shared-update-v2__comments-container'
        ].join(','))].filter(node => node !== target)
          .map(node => ({ box: node.getBoundingClientRect(), style: getComputedStyle(node) }))
          .filter(item => item.style.display !== 'none' && item.style.visibility !== 'hidden' && Number(item.style.opacity) !== 0)
          .filter(item => item.box.top > rect.top + 120 && item.box.width >= rect.width * 0.35 && item.box.height >= 32)
          .sort((a, b) => a.box.top - b.box.top);
        return Math.min(rect.height, candidates.length ? Math.max(180, candidates[0].box.top - rect.top) : rect.height);
      }

      function updateOverlay(el) {
        if (!el) { overlay.style.display = 'none'; return; }
        const r = el.getBoundingClientRect();
        overlay.style.display = 'block';
        const left = Math.max(0, r.left - frameMargins.left + frameEdges.left);
        const top = Math.max(0, r.top - frameMargins.top + frameEdges.top);
        const right = Math.min(window.innerWidth, r.right + frameMargins.right + frameEdges.right);
        const selectedHeight = postCaptureHeight(el, r);
        const bottom = Math.min(window.innerHeight, r.top + selectedHeight + frameMargins.bottom + frameEdges.bottom);
        overlay.style.left = left + 'px'; overlay.style.top = top + 'px';
        overlay.style.width = Math.max(0, right - left) + 'px';
        overlay.style.height = Math.max(0, bottom - top) + 'px';
        const edgeTopVisible = r.top - frameMargins.top + frameEdges.top >= 0;
        const edgeBottomVisible = r.top + selectedHeight + frameMargins.bottom + frameEdges.bottom <= window.innerHeight;
        for (const name of ['n', 'nw', 'ne']) handles[name].style.display = edgeTopVisible ? '' : 'none';
        for (const name of ['s', 'sw', 'se']) handles[name].style.display = edgeBottomVisible ? '' : 'none';
        badge.querySelector('[data-dc-status]').textContent = `Selected: ${Math.round(r.width)} × ${Math.round(selectedHeight)} CSS px · Esc to cancel`;
      }
      const onResizeMove = event => {
        if (!resizeDrag || !currentTarget) return;
        event.preventDefault();
        const dx = Math.round(event.clientX - resizeDrag.x), dy = Math.round(event.clientY - resizeDrag.y);
        if (resizeDrag.name === 'move') {
          frameEdges.left = resizeDrag.original.left + dx; frameEdges.right = resizeDrag.original.right + dx;
          frameEdges.top = resizeDrag.original.top + dy; frameEdges.bottom = resizeDrag.original.bottom + dy;
        } else {
          if (resizeDrag.name.includes('w')) frameEdges.left = resizeDrag.original.left + dx;
          if (resizeDrag.name.includes('e')) frameEdges.right = resizeDrag.original.right + dx;
          if (resizeDrag.name.includes('n')) frameEdges.top = resizeDrag.original.top + dy;
          if (resizeDrag.name.includes('s')) frameEdges.bottom = resizeDrag.original.bottom + dy;
        }
        updateOverlay(currentTarget);
      };
      const onResizeEnd = () => { resizeDrag = null; };
      const onFrameScroll = () => { if (currentTarget) updateOverlay(currentTarget); };
      badge.querySelector('[data-dc-move]').addEventListener('pointerdown', event => {
        if (!currentTarget) return;
        event.preventDefault(); event.stopPropagation(); frameLocked = true;
        if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
        resizeDrag = { name: 'move', x: event.clientX, y: event.clientY, original: { ...frameEdges } };
      });
      const outputFormat = badge.querySelector('[data-dc-format]');
      outputFormat.addEventListener('change', () => { badge.querySelector('[data-dc-custom]').hidden = outputFormat.value !== 'custom'; });
      const marginPreset = badge.querySelector('[data-dc-margin-preset]');
      const linkedMargins = badge.querySelector('[data-dc-margin-linked]');
      const marginInputs = [...badge.querySelectorAll('[data-dc-margin]')];
      function refreshMargins() {
        marginInputs.forEach(input => { input.value = frameMargins[input.dataset.dcMargin]; });
        if (currentTarget) updateOverlay(currentTarget);
      }
      marginPreset.addEventListener('change', () => {
        if (marginPreset.value === 'custom') return;
        const value = Number(marginPreset.value);
        Object.keys(frameMargins).forEach(edge => { frameMargins[edge] = value; });
        frameLocked = !!currentTarget;
        if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
        refreshMargins();
      });
      marginInputs.forEach(input => input.addEventListener('input', () => {
        const value = Math.max(0, Math.min(256, Number(input.value) || 0));
        if (linkedMargins.checked) Object.keys(frameMargins).forEach(edge => { frameMargins[edge] = value; });
        else frameMargins[input.dataset.dcMargin] = value;
        marginPreset.value = 'custom'; frameLocked = !!currentTarget;
        if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
        refreshMargins();
      }));
      linkedMargins.addEventListener('change', () => {
        if (!linkedMargins.checked) return;
        const value = frameMargins.top;
        Object.keys(frameMargins).forEach(edge => { frameMargins[edge] = value; });
        marginPreset.value = [0, 3, 8, 16].includes(value) ? String(value) : 'custom';
        frameLocked = !!currentTarget;
        if (moveRaf) { cancelAnimationFrame(moveRaf); moveRaf = 0; }
        refreshMargins();
      });
      badge.querySelector('[data-dc-margin-reset]').addEventListener('click', () => {
        Object.keys(frameMargins).forEach(edge => { frameMargins[edge] = initialMargin; });
        marginPreset.value = String(initialMargin); linkedMargins.checked = true; refreshMargins();
      });
      badge.querySelector('[data-dc-reset]').addEventListener('click', () => {
        Object.keys(frameEdges).forEach(edge => { frameEdges[edge] = 0; });
        frameLocked = false;
        if (currentTarget) updateOverlay(currentTarget);
      });

      let moveRaf = 0;
      let pointerX = 0;
      let pointerY = 0;
      const resolvePointer = () => {
        moveRaf = 0;
        const el = document.elementFromPoint(pointerX, pointerY);
        if (!el || overlay.contains(el) || badge.contains(el)) return;
        currentTarget = resolvePostElement(el);
        updateOverlay(currentTarget);
      };
      const onMove = e => {
        if (frameLocked || badge.contains(e.target)) return;
        pointerX = e.clientX;
        pointerY = e.clientY;
        if (!moveRaf) moveRaf = requestAnimationFrame(resolvePointer);
      };

      const cleanup = () => {
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        document.removeEventListener('pointermove', onResizeMove, true);
        document.removeEventListener('pointerup', onResizeEnd, true);
        window.removeEventListener('scroll', onFrameScroll, true);
        if (moveRaf) cancelAnimationFrame(moveRaf);
        overlay.remove();
        badge.remove();
        delete globalThis.__decupatCleanupPicker;
      };

      const onKey = e => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cleanup();
        }
      };

      const onClick = e => {
        if (badge.contains(e.target) || overlay.contains(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        const target = currentTarget || resolvePostElement(e.target);
        const outputPreset = outputFormat.value;
        const customWidth = Math.max(200, Math.min(8192, Number(badge.querySelector('[data-dc-width]').value) || 1080));
        const customHeight = Math.max(200, Math.min(8192, Number(badge.querySelector('[data-dc-height]').value) || 1080));
        cleanup();
        if (!target) return;

        // Detect real CSS background color
        let bgColor = '#FFFFFF';
        let cur = target;
        while (cur && cur !== document.documentElement) {
          const bg = getComputedStyle(cur).backgroundColor;
          if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') {
            bgColor = bg;
            break;
          }
          cur = cur.parentElement;
        }

        const rawText = (target.innerText || '').trim();
        const host = location.hostname.replace(/^www\./, '');
        const platformAuthorSelector = host.includes('bsky.app') || host.includes('bsky.social')
          ? 'a[aria-label="View profile"]'
          : host.includes('threads.net') || host.includes('threads.com')
            ? 'a[href^="/@"]'
            : host.includes('instagram.com')
              ? 'header a[href^="/"], a[role="link"][href^="/"]'
              : '';
        const authorNode = target.querySelector([
          '.update-components-actor__name',
          'a[href*="/in/"] span[aria-hidden="true"]',
          '[data-testid="User-Name"] a[role="link"] span',
          platformAuthorSelector,
          'h2 a',
          'h3 a',
          'strong a'
        ].filter(Boolean).join(','));
        const authorRaw = authorNode?.textContent?.replace(/\s+/g, ' ').trim() || document.querySelector('meta[name="author"]')?.content || document.title.split(':')[0]?.trim() || host;
        const author = authorRaw.replace(/\s*[·•]\s*(?:1st|2nd|3rd).*$/i, '').trim();

        function extractEngagements(root) {
          const values = rawText.split('\n').map(line => line.trim()).filter(Boolean);
          const attrs = [...root.querySelectorAll('[aria-label], [title], [data-count]')];
          for (const node of attrs) {
            for (const name of ['aria-label', 'title', 'data-count']) {
              const value = node.getAttribute(name)?.trim();
              if (value) values.push(value);
            }
          }
          const platformCounters = [
            ['.social-details-social-counts__reactions-count', 'reactions'],
            ['.social-details-social-counts__comments', 'comments'],
            ['.social-details-social-counts__reposts', 'reposts'],
            ['[data-test-reactions-count]', 'reactions'],
            ['[data-testid="replyBtn"]', 'replies'],
            ['[data-testid="repostCount"]', 'reposts'],
            ['[data-testid="quoteCount-expanded"]', 'quotes'],
            ['[data-testid="likeCount"], [data-testid="likeCount-expanded"]', 'likes'],
            ['[data-testid="bookmarkCount-expanded"]', 'saves']
          ];
          for (const [selector, label] of platformCounters) {
            for (const node of root.querySelectorAll(selector)) {
              const value = node.textContent?.trim();
              if (value && /\d/.test(value)) values.push(`${value} ${label}`);
            }
          }
          const linkedinCounts = root.querySelector('.social-details-social-counts, [data-view-name="feed-social-activity-counts"]');
          if (linkedinCounts) {
            const standaloneCounts = (linkedinCounts.innerText || '').split('\n')
              .map(value => value.trim())
              .filter(value => /^\d[\d.,\s]*[KkMmBb]?$/.test(value));
            ['reactions', 'comments', 'reposts'].forEach((label, index) => {
              if (standaloneCounts[index]) values.push(`${standaloneCounts[index]} ${label}`);
            });
          }
          const found = [];
          const seen = new Set();
          for (const value of values) {
            const clean = value.replace(/\s+/g, ' ').trim();
            if (clean.length > 140) continue;
            if (/^(?:comment|reaction|reply)\s+\d+$/i.test(clean)) continue;
            const match = clean.match(engagementBeforeLabel) || clean.match(engagementAfterLabel);
            if (!match) continue;
            const matched = match[0].replace(/\s+/g, ' ').trim();
            const count = matched.match(new RegExp(ENGAGEMENT_NUMBER, 'i'))?.[0]?.trim();
            const unit = matched.match(new RegExp(ENGAGEMENT_UNITS, 'i'))?.[0]?.toLocaleLowerCase() || '';
            const label = /like|aprecieri/.test(unit) ? 'likes'
              : /react|reac/.test(unit) ? 'reactions'
                : /comment|comentarii/.test(unit) ? 'comments'
                  : /share|distribuiri/.test(unit) ? 'shares'
                    : /repost|retweet|redistribuiri/.test(unit) ? 'reposts'
                      : /view|vizualiz/.test(unit) ? 'views'
                        : /upvote/.test(unit) ? 'upvotes'
                          : /repl/.test(unit) ? 'replies'
                            : /quote/.test(unit) ? 'quotes'
                              : /save|bookmark/.test(unit) ? 'saves' : unit;
            const normalized = count && label ? `${count} ${label}` : matched;
            const key = normalized.toLocaleLowerCase();
            if (!seen.has(key)) { seen.add(key); found.push(normalized); }
          }
          return found.slice(0, 12);
        }

        const engagements = extractEngagements(target);

        function extractPostText(root) {
          const platformSelectors = host.includes('linkedin.com')
            ? [
                '[data-view-name="feed-commentary"]',
                '[data-test-id="main-feed-activity-card__commentary"]',
                '.feed-shared-inline-show-more-text',
                '.feed-shared-update-v2__commentary',
                '.update-components-update-v2__commentary',
                '.feed-shared-text-view',
                '.update-components-text'
              ]
            : host.includes('facebook.com')
              ? ['[data-ad-preview="message"]', '[data-ad-comet-preview="message"]']
              : host === 'x.com' || host.includes('twitter.com')
                ? ['[data-testid="tweetText"]']
                : host.includes('instagram.com')
                  ? ['h1', 'article span[dir="auto"]']
                  : host.includes('threads.net') || host.includes('threads.com')
                    ? ['[data-pressable-container="true"] span[dir="auto"]', 'span[dir="auto"]']
                    : host.includes('bsky.app') || host.includes('bsky.social')
                      ? ['[data-testid^="postThreadItem-by-"] div[dir="auto"]', 'div[dir="auto"]']
                      : [];
          const candidates = platformSelectors
            .flatMap(selector => [...root.querySelectorAll(selector)])
            .filter(node => !node.closest('[data-view-name="feed-comment"], [data-view-name="comment"], [data-view-name*="reply"], .comments-comment-item, .feed-shared-update-v2__comments-container'))
            .map(node => node.innerText?.replace(/\s*(?:…?see (?:more|less)|vezi mai (?:mult|puțin|putin))\s*$/i, '').trim())
            .filter(Boolean)
            .filter(value => value.length >= 12 && value.length < Math.max(240, rawText.length * 0.82))
            .sort((a, b) => b.length - a.length);
          if (candidates[0]) return candidates[0].slice(0, 20000);

          const actionOnly = /^(?:like|comment|share|send|repost|reply|follow|save|apreciază|apreciaza|comentează|comenteaza|distribuie|trimite|salvează|salveaza)$/i;
          const engagementKeys = new Set(engagements.map(value => value.toLocaleLowerCase()));
          const lines = rawText.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
          const timePattern = /^\d+\s*(?:s|m|h|d|w|mo|yr|z|zi|zile|săpt|sapt|luni|an|ani)\b.*$/i;
          const absoluteDatePattern = /^(?:·\s*)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\s+(?:ian|feb|mar|apr|mai|iun|iul|aug|sept|oct|nov|dec)[a-z]*\s+\d{4})$/i;
          const timestampIndex = lines.findIndex(line => timePattern.test(line) || absoluteDatePattern.test(line));
          let start = timestampIndex >= 0 ? timestampIndex + 1 : 0;
          if (start === 0) {
            const authorIndex = lines.findIndex(line => line === author || line.startsWith(author + ' '));
            if (authorIndex >= 0) start = Math.min(lines.length, authorIndex + 1);
          }
          while (start < lines.length && (/^@[\w.-]+$/.test(lines[start]) || absoluteDatePattern.test(lines[start]) || /^(?:follow|following|urmărește|urmareste)$/i.test(lines[start]))) start += 1;
          const body = [];
          for (let index = start; index < lines.length; index++) {
            const line = lines[index];
            const lower = line.toLocaleLowerCase();
            const enoughBody = body.join(' ').length > 100;
            if (enoughBody && (line === author || line.startsWith(author + ' ') || /verified profile/i.test(line))) break;
            if (body.length && /^\d[\d.,\s]*[KkMmBb]?$/.test(line) && body.join(' ').length > 20) break;
            if (enoughBody && (engagementKeys.has(lower) || engagementBeforeLabel.test(line) || engagementAfterLabel.test(line))) break;
            if (actionOnly.test(line) || /^(?:feed post|linkedin)$/i.test(line)) continue;
            if (/^(?:…?see (?:more|less)|vezi mai (?:mult|puțin|putin))$/i.test(line)) continue;
            body.push(line);
          }
          return body.join('\n').slice(0, 20000);
        }

        const postText = extractPostText(target);
        const timeNode = target.querySelector('time');
        const blueskyDateLink = target.querySelector('a[href*="/post/"][aria-label]');
        const fallbackDate = rawText.split('\n').map(line => line.trim()).find(line => /^\d+\s*(?:s|m|h|d|w|mo|yr|z|zi|zile|săpt|sapt|luni|an|ani)\b/i.test(line));
        const postDate = timeNode?.dateTime || timeNode?.getAttribute('datetime') || timeNode?.textContent?.trim() || blueskyDateLink?.getAttribute('aria-label') || fallbackDate || '';
        const profileHandleNodes = [...target.querySelectorAll('a[aria-label="View profile"], a[href^="/@"]')];
        const profileHandleNode = profileHandleNodes.find(node => /@[A-Za-z0-9_.-]+/.test(node.innerText || node.textContent || ''));
        const routedProfileNode = profileHandleNodes[0] || target.querySelector('header a[href^="/"]');
        const routedHref = routedProfileNode?.getAttribute('href') || '';
        const routedHandle = routedHref.match(/\/@([A-Za-z0-9_.-]+)/)?.[0]
          || (host.includes('instagram.com') ? `@${routedHref.match(/^\/((?!p\/|reel\/)[A-Za-z0-9_.-]+)/)?.[1] || ''}` : '');
        const handleText = (
          target.querySelector('[data-testid="User-Name"]')?.innerText
          || profileHandleNode?.innerText
          || routedHandle
          || ''
        ).match(/@[A-Za-z0-9_.-]+/)?.[0] || '';
        const permalinkNode = target.querySelector('a[href*="/activity/"], a[href*="/posts/"], a[href*="/status/"], a[href*="/permalink/"], a[href*="story_fbid"], a[href*="/post/"], a[href*="/p/"], a[href*="/reel/"]');
        let postUrl = location.href;
        try { if (permalinkNode?.href) postUrl = new URL(permalinkNode.href, location.href).href; } catch {}

        const images = [...target.querySelectorAll('img')]
          .filter(i => i.naturalWidth >= 120 && i.naturalHeight >= 120)
          .map(i => i.currentSrc || i.src)
          .filter(s => s && s.startsWith('http'))
          .slice(0, 10);

        globalThis.__decupatPostTarget = target;
        const prevY = window.scrollY;
        const rect = target.getBoundingClientRect();

        // Global post boundary: keep the selected post and its engagement/actions,
        // but stop before the first real nested comment, reply, or comment composer.
        const captureHeight = postCaptureHeight(target, rect);

        const preferredAvatarSelector = [
          '[data-testid="Tweet-User-Avatar"] img',
          '[data-testid="userAvatarImage"]',
          'a[aria-label*="avatar" i] img',
          'header img',
          '.update-components-actor__avatar-image',
          '.feed-shared-actor__avatar img',
          'img[class*="EntityPhoto-circle"]',
          'img[class*="avatar" i]',
          'img[class*="profile" i]'
        ].join(',');
        const preferredAvatars = [...target.querySelectorAll(preferredAvatarSelector)];
        const avatarNodes = [...new Set([...preferredAvatars, ...target.querySelectorAll('img')])];
        const avatarCandidates = avatarNodes
          .map(image => ({ image, box: image.getBoundingClientRect(), style: getComputedStyle(image) }))
          .filter(item => item.style.display !== 'none' && item.style.visibility !== 'hidden' && Number(item.style.opacity) !== 0)
          .filter(item => item.box.top >= rect.top - 4 && item.box.top <= rect.top + 220)
          .filter(item => item.box.width >= 28 && item.box.width <= 180 && item.box.height >= 28 && item.box.height <= 180)
          .filter(item => item.box.width / Math.max(1, item.box.height) >= 0.72 && item.box.width / Math.max(1, item.box.height) <= 1.38)
          .map(item => {
            const identity = `${item.image.className || ''} ${item.image.getAttribute('data-testid') || ''} ${item.image.getAttribute('alt') || ''}`;
            const preferred = item.image.matches(preferredAvatarSelector) || /avatar|profile|entityphoto/i.test(identity);
            const sizeDistance = Math.abs(Math.max(item.box.width, item.box.height) - 56);
            const topDistance = Math.abs(item.box.top - rect.top);
            const leftDistance = Math.abs(item.box.left - rect.left);
            return { ...item, score: (preferred ? 10000 : 0) - sizeDistance * 8 - topDistance * 2 - leftDistance };
          })
          .sort((a, b) => b.score - a.score);
        const avatarRect = avatarCandidates[0]?.box;
        const avatarBounds = avatarRect ? {
          top: Math.max(0, avatarRect.top - rect.top),
          bottom: Math.min(captureHeight, avatarRect.bottom - rect.top),
          left: Math.max(0, avatarRect.left - rect.left),
          right: Math.min(rect.width, avatarRect.right - rect.left)
        } : null;

        // Measure exact DOM boundaries of all visible media elements inside the post
        // so trimBlankVerticalBands can NEVER crop into portrait, landscape, carousel, or multi-image media.
        const mediaSelector = 'img, video, canvas, picture, .update-components-image, .update-components-carousel, .feed-shared-image, [data-testid="tweetPhoto"]';
        const rawMediaRects = [...target.querySelectorAll(mediaSelector)]
          .map(el => {
            const mr = el.getBoundingClientRect();
            const st = getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return null;
            if (mr.width < Math.min(140, rect.width * 0.25) || mr.height < 120) return null;
            const identity = `${el.className || ''} ${el.getAttribute?.('aria-label') || ''} ${el.getAttribute?.('alt') || ''}`;
            if (/(?:avatar|profile|reaction|emoji|icon|badge)/i.test(identity)) return null;
            const relTop = Math.max(0, mr.top - rect.top);
            const relBottom = Math.min(captureHeight, mr.bottom - rect.top);
            const relLeft = Math.max(0, mr.left - rect.left);
            const relRight = Math.min(rect.width, mr.right - rect.left);
            if (relBottom <= relTop) return null;
            return { top: relTop, bottom: relBottom, left: relLeft, right: relRight, width: mr.width, height: mr.height, area: mr.width * mr.height };
          })
          .filter(Boolean);

        const largestMediaArea = rawMediaRects.length ? Math.max(...rawMediaRects.map(media => media.area)) : 0;
        const mediaRects = rawMediaRects.filter(media => media.area >= largestMediaArea * 0.16);

        const mediaBounds = mediaRects.length ? {
          count: mediaRects.length,
          minTop: Math.min(...mediaRects.map(m => m.top)),
          maxBottom: Math.max(...mediaRects.map(m => m.bottom)),
          minLeft: Math.min(...mediaRects.map(m => m.left)),
          maxRight: Math.max(...mediaRects.map(m => m.right)),
          aspect: (Math.max(...mediaRects.map(m => m.right)) - Math.min(...mediaRects.map(m => m.left))) / Math.max(1, Math.max(...mediaRects.map(m => m.bottom)) - Math.min(...mediaRects.map(m => m.top)))
        } : null;

        chrome.runtime.sendMessage({
          target: 'worker',
          type: 'capturePickedPost',
          info: {
            type: 'social-post',
            captureMode,
            outputPreset, customWidth, customHeight,
            platform: host,
            author,
            handle: handleText,
            text: postText || rawText.slice(0, 20000),
            rawText: rawText.slice(0, 20000),
            postDate,
            engagements,
            images,
            bgColor,
            sourceUrl: postUrl,
            sourceTitle: document.title,
            capturedAt: new Date().toISOString(),
            prevY,
            frameEdges: { ...frameEdges },
            frameMargins: { ...frameMargins },
            postBox: {
              docTop: rect.top + window.scrollY,
              docLeft: Math.max(0, rect.left),
              width: Math.min(window.innerWidth - Math.max(0, rect.left), Math.max(1, rect.width)),
              height: Math.max(1, captureHeight),
              viewportWidth: window.innerWidth,
              viewportHeight: window.innerHeight,
              documentHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0),
              mediaBounds,
              avatarBounds
            }
          }
        });
      };

      badge.querySelector('[data-dc-apply]').addEventListener('click', () => {
        if (!currentTarget) return;
        onClick({ target: currentTarget, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
      });
      badge.querySelector('[data-dc-cancel]').addEventListener('click', cleanup);

      globalThis.__decupatCleanupPicker = cleanup;
      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('pointermove', onResizeMove, true);
      document.addEventListener('pointerup', onResizeEnd, true);
      window.addEventListener('scroll', onFrameScroll, true);
      return { ok: true };
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }, [captureMode, initialMargin]);

  return { ok: true };
}

async function capturePickedPostFromTab(tab, info) {
  if (!tab?.id || !tab.windowId || !info?.postBox) throw Error('No post selected.');
  const box = !info.articleCapture && info.captureMode !== 'image'
    ? adjustCaptureBox(expandCaptureBox(info.postBox, info.frameMargins ?? 3), info.frameEdges) : { ...info.postBox };
  info.postBox = box;
  const vh = Math.max(1, box.viewportHeight);
  const maxPostH = Math.min(box.height, info.articleCapture ? 24000 : 8000);
  box.height = maxPostH;
  const overlap = info.articleCapture ? Math.min(240, Math.floor(vh * .3)) : 0;
  const step = Math.max(1, vh - overlap);
  const scrollTargets = [];
  for (let offset = 0; offset < maxPostH; offset += step) {
    const remaining = maxPostH - offset;
    const scrollY = !info.articleCapture && remaining < vh && offset > 0
      ? Math.max(0, box.docTop + maxPostH - vh)
      : Math.max(0, box.docTop + offset - overlap);
    scrollTargets.push(Math.round(scrollY));
    if (scrollTargets.length >= (info.articleCapture ? 60 : 10)) break;
  }
  const uniqueScrolls = [...new Set(scrollTargets)];
  const postSlices = [];
  const progressLabel = info.articleCapture ? 'Capturing article' : 'Capturing social post';
  await setCaptureProgress(tab.id, progressLabel, 0, uniqueScrolls.length);

  try {
    await inject(tab.id, () => {
      const target = globalThis.__decupatPostTarget;
      const hidden = [];
      for (const el of document.querySelectorAll('*')) {
        if (target && (el === target || el.contains(target))) continue;
        const st = getComputedStyle(el);
        if ((st.position === 'fixed' || st.position === 'sticky') && el.style.visibility !== 'hidden') {
          hidden.push([el, el.style.visibility]);
          el.style.visibility = 'hidden';
        }
      }
      globalThis.__decupatPostHidden = hidden;
      return { ok: true };
    });

    for (let i = 0; i < uniqueScrolls.length; i++) {
      const y = uniqueScrolls[i];
      const pos = await inject(tab.id, (targetY, articleCapture, docTop, docLeft, marginTop, marginLeft) => {
        window.scrollTo({ top: targetY, behavior: 'instant' });
        const target = globalThis.__decupatPostTarget;
        const r = target ? target.getBoundingClientRect() : { top: 0, left: 0 };
        return { scrollY: window.scrollY, relTop: articleCapture ? docTop - window.scrollY : r.top - marginTop, relLeft: articleCapture ? docLeft - window.scrollX : r.left - marginLeft };
      }, [y, !!info.articleCapture, box.docTop, box.docLeft, box.marginTop || 0, box.marginLeft || 0]);

      await sleep(i === 0 ? 180 : 560);
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      postSlices.push({ dataUrl, scrollY: pos.scrollY, relTop: pos.relTop, relLeft: pos.relLeft });
      await setCaptureProgress(tab.id, progressLabel, i + 1, uniqueScrolls.length);
    }
  } catch (error) {
    await setCaptureProgress(tab.id, error.message || 'Capture failed', 0, uniqueScrolls.length, 'error');
    throw error;
  } finally {
    await inject(tab.id, (prevY) => {
      if (globalThis.__decupatPostHidden) {
        for (const [el, prev] of globalThis.__decupatPostHidden) el.style.visibility = prev;
        delete globalThis.__decupatPostHidden;
      }
      delete globalThis.__decupatPostTarget;
      window.scrollTo({ top: prevY, behavior: 'instant' });
      return { ok: true };
    }, [info.prevY]).catch(() => {});
  }

  info.postSlices = postSlices;
  try {
    await chrome.storage.local.set({ captureProgress: { tabId: tab.id, label: 'Opening Studio…', current: uniqueScrolls.length, total: uniqueScrolls.length, phase: 'preparing', updatedAt: Date.now() } });
    await openStudioTab(info.articleCapture ? 'article' : 'capture', info);
  } finally {
    await clearCaptureProgress(tab.id);
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((m, s, reply) => {
  if (m.target !== 'worker') return;
  (async () => {
    if (m.type === 'prepareYouTubeEmbed') {
      if (!s.tab?.id || !s.url?.startsWith(chrome.runtime.getURL('studio.html'))) throw Error('Open Video Studio to preview this link.');
      return prepareYouTubeEmbed(s.tab.id);
    }
    if (m.type === 'embeddedVideoAction') {
      if (!s.tab?.id || !s.url?.startsWith(chrome.runtime.getURL('studio.html'))) throw Error('Open Video Studio to control this video.');
      if (!['preview', 'time', 'step', 'audio', 'thumbnail'].includes(m.action)) throw Error('Unsupported video command.');
      return embeddedRecorder(s.tab.id, m.action, m.options || {});
    }
    if (m.type === 'captureEmbeddedThumbnail') {
      if (!s.tab?.id || !s.url?.startsWith(chrome.runtime.getURL('studio.html'))) throw Error('Open Video Studio to capture this frame.');
      const tab = await chrome.tabs.get(s.tab.id);
      if (!tab.active) throw Error('Keep the Studio tab visible to capture this frame.');
      return { dataUrl: await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }) };
    }
    if (m.type === 'openStudio') return openStudioTab(m.module || 'capture', m.payload || null);
    if (m.type === 'toggleFloatingBar') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return toggleFloatingBar(tab, !!m.forceShow);
    }
    if (m.type === 'floatingBarState') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || /^(chrome|edge|about|chrome-extension):/.test(tab.url || '')) return { visible: false, available: false };
      const state = await inject(tab.id, () => ({ visible: !!document.getElementById('__decupat-floating-bar-host') }));
      return { ...state, available: true };
    }
    if (m.type === 'quickCapture') {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const active = tabs.find(t => t.active);
      const target = (active && !active.url?.startsWith('chrome-extension://'))
        ? active
        : tabs.filter(t => /^https?:\/\//i.test(t.url || '')).sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
      if (!target?.id) throw Error('Open the page you want to capture in this window first.');
      if (!target.active) await chrome.tabs.update(target.id, { active: true });
      return quickCaptureTab(target);
    }
    if (m.type === 'extractArticle') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return extractArticleFromTab(tab);
    }
    if (m.type === 'pickArticle') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return startArticlePicker(tab);
    }
    if (m.type === 'capturePickedArticle') {
      const result = await extractArticleFromTab(s.tab, true, false);
      if (!m.info?.postBox) throw Error('Article selection was lost. Please hover and click again.');
      result.article.captureOffsetX = m.info.captureOffsetX || 0;
      result.article.captureOffsetY = m.info.captureOffsetY || 0;
      if (m.info.fullPage) {
        try { return await quickCaptureTab(s.tab, result.article); }
        finally { await inject(s.tab.id, () => { delete globalThis.__decupatPostTarget; return { ok: true }; }).catch(() => {}); }
      }
      return capturePickedPostFromTab(s.tab, { ...m.info, articleData: result.article });
    }
    if (m.type === 'extractPost') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (m.captureMode === 'image') return startImagePicker(tab);
      return startPostPicker(tab, m.captureMode || 'full');
    }
    if (m.type === 'capturePickedPost') {
      return capturePickedPostFromTab(s.tab, m.info);
    }
    if (m.type === 'status') {
      const { state } = await chrome.storage.local.get('state');
      if (state?.phase === 'saving') return state;
      if (state?.busy && !starting) {
        const live = await sessionRecorder(state, 'status').catch(() => ({ busy: false }));
        if (!live.busy) await setState('Ready when you are.');
        else return { ...state, elapsed: live.elapsed, phase: live.phase };
      }
      return (await chrome.storage.local.get('state')).state || { busy: false, message: 'Ready when you are.' };
    }
    if (m.type === 'preview') return player(m.tabId, 'preview');

    if (m.type === 'startEmbeddedVideo') {
      if (!s.tab?.id || !s.url?.startsWith(chrome.runtime.getURL('studio.html'))) throw Error('Open Video Studio to record this video.');
      if (starting) throw Error('A recording is already starting.');
      starting = true;
      const tabId = s.tab.id;
      const token = crypto.randomUUID();
      let prepared = false;
      try {
        const { state } = await chrome.storage.local.get('state');
        if (state?.busy && (await sessionRecorder(state, 'status').catch(() => ({ busy: false }))).busy) throw Error('A recording is already active.');
        const duration = m.end - m.start;
        if (!Number.isFinite(duration) || duration <= 0 || duration > 3600 || !Number.isFinite(m.start) || m.start < 0) {
          throw Error('Choose a clip duration between 1 second and 60 minutes.');
        }
        await setState('Preparing YouTube video capture…', true, { tabId, token, embedded: true });
        prepared = true;
        const options = { mode: 'range', start: m.start, end: m.end, token, duration, filename: m.filename, quality: m.quality };
        const info = await embeddedRecorder(tabId, 'prepare', options);
        await embeddedRecorder(tabId, 'play', { token });
        const capture = await embeddedRecorder(tabId, 'start', options);
        await setState(`Recording video · ${capture.width} × ${capture.height}`, true, {
          tabId, token, embedded: true, platform: info.platform, duration,
          width: capture.width, height: capture.height, phase: 'recording'
        });
        return { started: true, duration };
      } catch (error) {
        if (prepared) {
          await embeddedRecorder(tabId, 'cancel', { token }).catch(() => {});
          await embeddedRecorder(tabId, 'release', { token }).catch(() => {});
          await setState(error.message);
        }
        throw error;
      } finally { starting = false; }
    }

    if (m.type === 'start') {
      if (starting) throw Error('A recording is already starting.');
      starting = true;
      const token = crypto.randomUUID();
      let prepared = false;
      try {
        const { state } = await chrome.storage.local.get('state');
        if (state?.busy && (await sessionRecorder(state, 'status').catch(() => ({ busy: false }))).busy) {
          throw Error('A recording is already active.');
        }
        if (!['range', 'now'].includes(m.mode)) throw Error('Select a recording mode.');
        const duration = m.mode === 'now' ? m.duration : m.end - m.start;
        if (!Number.isFinite(duration) || duration <= 0 || duration > 3600 || (m.mode === 'range' && (!Number.isFinite(m.start) || m.start < 0))) {
          throw Error('Choose a clip duration between 1 second and 60 minutes.');
        }
        const tab = await chrome.tabs.get(m.tabId);
        if (tab.mutedInfo?.muted) throw Error('Unmute the browser tab before recording.');
        await setState('Preparing direct video capture…', true, { tabId: m.tabId, token });
        prepared = true;
        const info = await player(m.tabId, 'prepare', { ...m, token });
        await player(m.tabId, 'play', { token });
        const capture = await recorder(m.tabId, 'start', { ...m, token, duration });
        await setState(`Recording video only · ${capture.width} × ${capture.height}`, true, {
          tabId: m.tabId, token, platform: info.platform, duration,
          width: capture.width, height: capture.height, phase: 'recording'
        });
      } catch (e) {
        if (prepared) {
          await recorder(m.tabId, 'cancel', { token }).catch(() => {});
          await player(m.tabId, 'release', { token }).catch(() => {});
          await setState(e.message);
        }
        throw e;
      } finally {
        starting = false;
      }
    }

    if (m.type === 'stop') {
      const { state } = await chrome.storage.local.get('state');
      if (state?.tabId) await sessionRecorder(state, 'stop');
    }

    if (['saving', 'save', 'error'].includes(m.type)) {
      const { state } = await chrome.storage.local.get('state');
      if (!s.tab || s.tab.id !== state?.tabId || m.token !== state?.token) {
        throw Error('Recording session mismatch.');
      }
      if (m.type === 'saving') await setState('Finishing your MP4…', true, {
        tabId: state.tabId, token: state.token, embedded: state.embedded, platform: state.platform,
        duration: state.duration, width: state.width, height: state.height, phase: 'saving'
      });
      if (m.type === 'save') {
        if (!m.url?.startsWith('blob:')) throw Error('Invalid recording URL.');
        const id = await chrome.downloads.download({ url: m.url, filename: m.filename, saveAs: true });
        downloadRefs.set(id, { tabId: s.tab.id, url: m.url, embedded: !!state.embedded });
        await setState(m.note || 'Your MP4 is ready to save.', false, { downloadId: id });
        return { id };
      }
      if (m.type === 'error') await setState(m.error);
    }

    return { ok: true };
  })().then(reply, e => reply({ error: e.message }));
  return true;
});

chrome.commands.onCommand.addListener(async command => {
  if (command === 'open-studio') await openStudioTab('capture');
  if (command === 'toggle-floating-bar') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await toggleFloatingBar(tab).catch(() => {});
  }
  if (command === 'quick-capture') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await quickCaptureTab(tab).catch(() => {});
  }
});

chrome.runtime.onStartup.addListener(() => setState('Ready when you are.'));

chrome.downloads.onChanged.addListener(async delta => {
  if (!['complete', 'interrupted'].includes(delta.state?.current)) return;
  const ref = downloadRefs.get(delta.id);
  if (ref) {
    downloadRefs.delete(delta.id);
    await sessionRecorder(ref, 'revoke', { url: ref.url }).catch(() => {});
  }
  const { state } = await chrome.storage.local.get('state');
  if (!state?.busy && state?.downloadId === delta.id) {
    await setState(delta.state.current === 'complete' ? 'Saved to your computer.' : 'Download cancelled or interrupted.');
  }
});
