const $ = id => document.getElementById(id);
const VERSION = '1.3.0';
const RELEASE_HISTORY = [{ version: '1.3.0', date: '2026-11-23', notes: ['New Studio, popup and Floating Bar switch', 'Preview video links inside Studio, including YouTube player identity fix', 'Social post watermark box with editable note and three logo positions', 'Carousel editor and multi-export PNG/JPG/PDF', 'Progress for long captures and video'] }];

let workspaces = [];
let activeWorkspace = null;
let currentImage = null;
let brandingSourceImage = null;
let originalImage = null;
let socialRawImage = null;
let socialCardImage = null;
let lastImageDrawRect = null;
let cropSelection = null;
let imgTransform = { zoom: 1, x: 0, y: 0 };
let panning = null;
let cropDrag = null;
let currentSourceMeta = {};
let annotations = [];
let redoStack = [];
let drawing = null;
let parsedSubtitles = [];
let currentArticle = null;
let articleCarouselSlides = [];
let selectedArticleSlide = 0;
let brandingPreviewFormat = 'portrait';
let captureBackground = null;
let captureBackgroundImage = null;
let cachedDirHandle = null;

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => { t.hidden = true; }, 2800);
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>'"]/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  })[char]);
}

// --- Studio navigation and theme ---
const navButtons = [...document.querySelectorAll('.studio-nav button[data-module]')];
const panels = [...document.querySelectorAll('.studio-main > section')];
const toolsToggle = $('tools-toggle');
function setToolsOpen(open) {
  document.body.classList.toggle('tools-open', open);
  toolsToggle.setAttribute('aria-expanded', String(open));
  $('tools-scrim').hidden = !open;
}
toolsToggle.addEventListener('click', () => setToolsOpen(!document.body.classList.contains('tools-open')));
$('tools-scrim').addEventListener('click', () => setToolsOpen(false));
document.addEventListener('keydown', event => { if (event.key === 'Escape') setToolsOpen(false); });

function activateModule(name) {
  const map = { screenshot: 'capture', article: 'capture', ads: 'capture', tv: 'video', workspaces: 'projects', library: 'projects' };
  const resolved = map[name] || name;
  const valid = navButtons.some(b => b.dataset.module === resolved) ? resolved : 'capture';
  const activeNav = ['article', 'library'].includes(name) ? name : valid;
  navButtons.forEach(b => b.dataset.module === activeNav ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  panels.forEach(p => p.hidden = p.id !== `panel-${valid}`);
  toolsToggle.disabled = !document.querySelector(`#panel-${valid} > .side-panel`);
  history.replaceState(null, '', `#${activeNav}`);
  toolsToggle.setAttribute('aria-controls', `panel-${valid}`);
  setToolsOpen(false);

  if (name === 'article') setCaptureSubmode('article');
  else if (name === 'ads') setCaptureSubmode('ads');
  else if (name === 'screenshot' || name === 'capture') setCaptureSubmode('screenshot');

  if (valid === 'projects') { renderWorkspaces(); renderLibrary(); }
  if (valid === 'branding') { syncBrandingUI(); renderBrandingPreview(); }
  if (valid === 'watermark') renderWatermarkPreview();
  if (valid === 'capture') { renderCanvas(); renderAdComparison(); }
}
navButtons.forEach(b => b.addEventListener('click', () => activateModule(b.dataset.module)));
document.querySelectorAll('[data-go]').forEach(button => button.addEventListener('click', () => activateModule(button.dataset.go)));
$('nav-settings').addEventListener('click', () => $('open-settings-btn').click());
const formatControls = document.querySelector('#panel-capture .output-formats');
$('capture-format-placement').append(formatControls);

function setCaptureSubmode(sub) {
  navButtons.forEach(b => b.dataset.module === (sub === 'article' ? 'article' : 'capture') ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  document.body.dataset.captureSubmode = sub;
  if (!$('panel-capture').hidden) history.replaceState(null, '', sub === 'article' ? '#article' : '#capture');
  [...document.querySelectorAll('#capture-submodes button')].forEach(b => b.setAttribute('aria-pressed', String(b.dataset.sub === sub)));
  const articleCaptureVisible = sub === 'article' && !!currentArticle && !!currentImage && !!currentSourceMeta.articleCapture;
  $('subview-screenshot').hidden = sub !== 'screenshot' && !articleCaptureVisible;
  $('subview-article').hidden = sub !== 'article' || articleCaptureVisible;
  $('subview-ads').hidden = sub !== 'ads';
  $('cap-editing-tools').hidden = sub !== 'screenshot';
  if (sub === 'ads') renderAdComparison();
  if (sub === 'screenshot') requestAnimationFrame(updateMoveGuards);
}
[...document.querySelectorAll('#capture-submodes button')].forEach(b => {
  b.addEventListener('click', () => setCaptureSubmode(b.dataset.sub));
});

$('theme-select').addEventListener('change', async () => {
  const theme = $('theme-select').value;
  document.documentElement.dataset.theme = theme;
  await chrome.storage.local.set({ studioTheme: theme });
});

// Settings Modal
$('open-settings-btn').onclick = () => { $('settings-backdrop').hidden = false; renderSettings(); };
$('settings-x').onclick = () => { $('settings-backdrop').hidden = true; };

// --- Workspace Manager ---
function ensureBrandingDefaults(ws) {
  const def = DecupatDB.defaultWorkspace().branding;
  ws.branding = { ...def, ...(ws.branding || {}) };
  ws.branding.footerHeights = { ...def.footerHeights, ...(ws.branding.footerHeights || {}) };
  if (!Number.isFinite(ws.branding.footerHeights.story)) ws.branding.footerHeights.story = ws.branding.footerHeights.other || 270;
  if (!Number.isFinite(ws.branding.footerHeights.landscape)) ws.branding.footerHeights.landscape = ws.branding.footerHeights.other || 270;
  if (!Number.isFinite(ws.branding.footerHeights.original)) ws.branding.footerHeights.original = ws.branding.footerHeights.auto || 270;
  if (!Number.isFinite(ws.branding.logoWidthPct)) ws.branding.logoWidthPct = 40;
  return ws;
}

async function loadWorkspaces() {
  await flushWatermarkSave();
  workspaces = (await DecupatDB.ensureInitialWorkspace()).map(ensureBrandingDefaults);
  const { activeWorkspaceId } = await chrome.storage.local.get('activeWorkspaceId');
  activeWorkspace = workspaces.find(w => w.id === activeWorkspaceId && !w.archived) || workspaces.find(w => !w.archived) || workspaces[0];
  await chrome.storage.local.set({ activeWorkspaceId: activeWorkspace.id });
  renderWorkspaceSelect();
  await restoreWatermarkForWorkspace(activeWorkspace);
}

function renderWorkspaceSelect() {
  const sel = $('workspace-select');
  sel.innerHTML = '';
  workspaces.filter(w => !w.archived).forEach(w => {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = w.name;
    if (w.id === activeWorkspace?.id) opt.selected = true;
    sel.append(opt);
  });
}

$('workspace-select').addEventListener('change', async () => {
  await flushWatermarkSave();
  activeWorkspace = workspaces.find(w => w.id === $('workspace-select').value) || activeWorkspace;
  await chrome.storage.local.set({ activeWorkspaceId: activeWorkspace.id });
  await restoreWatermarkForWorkspace(activeWorkspace);
  syncBrandingUI();
  renderCanvas();
  renderBrandingPreview();
  renderWorkspaces();
  renderLibrary();
});

async function createWorkspacePrompt() {
  const name = prompt('Workspace name:', `Client Workspace ${workspaces.length + 1}`);
  if (!name || !name.trim()) return;
  const ws = { ...DecupatDB.defaultWorkspace(), id: 'ws-' + crypto.randomUUID().slice(0, 8), name: name.trim() };
  await DecupatDB.putOne('workspaces', ws);
  syncWorkspacesToFolder(false).catch(() => {});
  await chrome.storage.local.set({ activeWorkspaceId: ws.id });
  await loadWorkspaces();
  renderWorkspaces();
  showToast(`Workspace "${ws.name}" created.`);
}
$('btn-create-ws').onclick = createWorkspacePrompt;
$('ws-quick-new').onclick = createWorkspacePrompt;

async function renderWorkspaces() {
  const items = await DecupatDB.getAll('items');
  const activeItems = items.filter(i => i.workspaceId === activeWorkspace?.id);
  $('ws-dashboard-stats').innerHTML = `
    <div class="card"><div class="muted">Active Workspace</div><strong>${activeWorkspace?.name || '—'}</strong></div>
    <div class="card"><div class="muted">Saved Assets</div><strong>${activeItems.length}</strong></div>
    <div class="card"><div class="muted">Active Workspaces</div><strong>${workspaces.filter(w => !w.archived).length}</strong></div>
    <div class="card"><div class="muted">Archived</div><strong>${workspaces.filter(w => w.archived).length}</strong></div>
  `;

  const list = $('ws-list');
  list.innerHTML = '';
  workspaces.forEach(ws => {
    const count = items.filter(i => i.workspaceId === ws.id).length;
    const card = document.createElement('div');
    card.className = 'card form-stack';
    card.style.padding = '12px';
    card.innerHTML = `
      <div class="row-between"><strong>${ws.name}</strong><span class="muted">${ws.archived ? 'Archived' : count + ' items'}</span></div>
      <div class="row-gap">
        <button class="btn-ghost btn-sm" data-act="switch">Switch</button>
        <button class="btn-ghost btn-sm" data-act="rename">Rename</button>
        <button class="btn-ghost btn-sm" data-act="dup">Duplicate</button>
        <button class="btn-ghost btn-sm" data-act="arch">${ws.archived ? 'Restore' : 'Archive'}</button>
        <button class="btn-ghost btn-sm" data-act="del">Delete</button>
      </div>
    `;
    card.querySelector('[data-act="switch"]').onclick = async () => {
      ws.archived = false; await DecupatDB.putOne('workspaces', ws);
      await chrome.storage.local.set({ activeWorkspaceId: ws.id });
      await loadWorkspaces(); renderWorkspaces(); renderLibrary();
    };
    card.querySelector('[data-act="rename"]').onclick = async () => {
      const n = prompt('Rename workspace:', ws.name);
      if (!n || !n.trim()) return;
      ws.name = n.trim(); ws.updatedAt = new Date().toISOString();
      await DecupatDB.putOne('workspaces', ws);
      syncWorkspacesToFolder(false).catch(() => {});
      await loadWorkspaces(); renderWorkspaces();
    };
    card.querySelector('[data-act="dup"]').onclick = async () => {
      const copy = structuredClone(ws);
      copy.id = 'ws-' + crypto.randomUUID().slice(0, 8);
      copy.name = ws.name + ' (Copy)';
      copy.archived = false;
      copy.createdAt = new Date().toISOString();
      await DecupatDB.putOne('workspaces', copy);
      syncWorkspacesToFolder(false).catch(() => {});
      await loadWorkspaces(); renderWorkspaces();
      showToast(`Duplicated "${ws.name}" settings.`);
    };
    card.querySelector('[data-act="arch"]').onclick = async () => {
      ws.archived = !ws.archived;
      await DecupatDB.putOne('workspaces', ws);
      await loadWorkspaces(); renderWorkspaces();
    };
    card.querySelector('[data-act="del"]').onclick = () => {
      if (workspaces.length <= 1) return showToast('At least one workspace must remain.');
      $('delete-ws-summary').textContent = `This will permanently delete "${ws.name}" and ${count} saved media items in this workspace.`;
      $('delete-ws-backdrop').hidden = false;
      $('delete-ws-confirm').onclick = async () => {
        for (const it of items.filter(i => i.workspaceId === ws.id)) await DecupatDB.deleteOne('items', it.id);
        await DecupatDB.deleteOne('workspaces', ws.id);
        $('delete-ws-backdrop').hidden = true;
        await loadWorkspaces(); renderWorkspaces(); renderLibrary();
        showToast('Workspace deleted.');
      };
    };
    list.append(card);
  });
}
$('delete-ws-cancel').onclick = () => { $('delete-ws-backdrop').hidden = true; };

// --- Capture Studio: Paste Post URL (Primary), Paste Image Ctrl+V (Secondary), Capture Current Tab (Fallback) ---
$('cap-url-go').onclick = () => {
  const raw = ($('cap-url-input').value || '').trim();
  const box = $('cap-url-detected');
  if (!raw) { box.hidden = false; box.textContent = 'Enter a social post or article URL first.'; return; }
  try {
    const u = new URL(raw);
    const h = u.hostname.replace(/^www\./, '').toLowerCase();
    const map = [
      ['linkedin.com', 'LinkedIn Post'], ['x.com', 'X Post'], ['twitter.com', 'X Post'],
      ['facebook.com', 'Facebook Post'], ['instagram.com', 'Instagram Post'], ['threads.net', 'Threads Post'], ['threads.com', 'Threads Post'],
      ['bsky.app', 'Bluesky Post'], ['bsky.social', 'Bluesky Post'],
      ['tiktok.com', 'TikTok Video'], ['reddit.com', 'Reddit Post'], ['youtube.com', 'YouTube'], ['ispot.tv', 'iSpot.tv Ad']
    ];
    const detected = map.find(([d]) => h === d || h.endsWith('.' + d));
    const substack = h === 'substack.com' || h.endsWith('.substack.com');
    const plat = substack ? 'Substack Article / Note' : detected?.[1] || `Article / Web Page (${h})`;
    const captureHint = detected
      ? (/YouTube|TikTok Video|iSpot/.test(plat) ? 'use Video Clip or Full Page Capture' : 'use Post Capture and hover the post')
      : substack ? 'use Floating Bar → Articles for a newsletter, or Social Post for a Note'
      : 'use Floating Bar → Capture → Articles, then hover and click the article body';
    box.hidden = false;
    box.textContent = `Detected: ${plat}. The page will open in a new tab; ${captureHint}.`;
    chrome.tabs.create({ url: u.href, active: true });
  } catch {
    box.hidden = false;
    box.textContent = 'Invalid URL format. Include https://';
  }
};

async function loadPastedBlob(blob, label = 'Pasted Screenshot') {
  const url = URL.createObjectURL(blob);
  const img = await loadImg(url);
  currentImage = img;
  originalImage = img;
  cropSelection = null;
  resetImgTransform();
  annotations = [];
  redoStack = [];
  const hash = await DecupatDB.sha256Blob(blob);
  currentSourceMeta = { type: 'pasted-image', sourceTitle: label, sourceUrl: 'clipboard', capturedAt: new Date().toISOString(), hash };
  $('integrity-bar').textContent = `Integrity SHA-256: ${hash}`;
  $('post-text-box').hidden = true;
  setCaptureSubmode('screenshot');
  updateCropUI();
  renderCanvas();
  showToast(`${label} loaded in Capture Studio.`);
}

$('capture-upload').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try { await loadPastedBlob(file, file.name); }
  catch (error) { showToast(`Image could not be loaded: ${error.message}`); }
  finally { event.target.value = ''; }
});
$('capture-paste-url').onclick = () => { setToolsOpen(true); $('cap-url-input').focus(); };
$('capture-paste-image').onclick = async () => {
  try {
    if (!navigator.clipboard?.read) throw Error('Use Ctrl+V to paste an image.');
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find(value => value.startsWith('image/'));
      if (type) { await loadPastedBlob(await item.getType(type), 'Clipboard image'); return; }
    }
    throw Error('Copy an image first, then paste it.');
  } catch (error) { showToast(error.message || 'Use Ctrl+V to paste an image.'); }
};
$('capture-current-tab').onclick = async () => {
  const button = $('capture-current-tab'); button.disabled = true;
  try {
    const result = await chrome.runtime.sendMessage({ target: 'worker', type: 'quickCapture' });
    if (result?.error) throw Error(result.error);
  } catch (error) { showToast(error.message || 'Could not capture the page.'); }
  finally { button.disabled = false; }
};
$('inspector-canvas').onclick = () => $('panel-capture').querySelector('.inspector-panel').scrollTo({ top: 0, behavior: 'smooth' });
$('inspector-export').onclick = () => $('capture-export-heading').scrollIntoView({ behavior: 'smooth', block: 'start' });
const captureDrop = $('subview-screenshot');
captureDrop.addEventListener('dragover', event => { if ([...(event.dataTransfer?.types || [])].includes('Files')) event.preventDefault(); });
captureDrop.addEventListener('drop', async event => {
  const file = [...(event.dataTransfer?.files || [])].find(item => /^image\/(png|jpeg|webp)$/.test(item.type));
  if (!file) return;
  event.preventDefault();
  try { await loadPastedBlob(file, file.name); }
  catch (error) { showToast(`Image could not be loaded: ${error.message}`); }
});

window.addEventListener('paste', async e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (!item) return;
  const blob = item.getAsFile();
  if (blob && !$('panel-branding').hidden) {
    try { await loadBrandingSource(blob, 'Clipboard image'); }
    catch (error) { showToast(error.message || 'Could not load the image.'); }
    return;
  }
  if (blob && !$('panel-watermark').hidden) {
    try { watermarkSource = await watermarkReadImage(blob); renderWatermarkPreview(); showToast('Image pasted into Watermark Studio.'); }
    catch (error) { showToast(error.message); }
    return;
  }
  if (blob) await loadPastedBlob(blob, 'Clipboard Image');
});

// --- Video Studio (Manual HH:MM:SS Start/End, No Sliders for Interval, Auto Duration) ---
const vid = $('studio-video');
const embeddedVideo = $('studio-video-embed');
function fmtTime(sec) {
  const n = Math.max(0, Math.floor(sec || 0));
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, '0')).join(':');
}
function parseHMS(val) {
  const m = (val || '').trim().match(/^(\d{2}):([0-5]\d):([0-5]\d)$/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}
function updateVideoDurationUI() {
  const s = parseHMS($('vid-start').value);
  const e = parseHMS($('vid-end').value);
  const txt = (s !== null && e !== null && e > s) ? fmtTime(e - s) : 'Invalid range';
  $('vid-calc-duration').textContent = txt;
  $('vid-duration-badge').textContent = `Duration: ${txt}`;
}
$('vid-start').addEventListener('input', updateVideoDurationUI);
$('vid-end').addEventListener('input', updateVideoDurationUI);

[...document.querySelectorAll('#vid-source-tabs button')].forEach(b => {
  b.addEventListener('click', () => {
    [...document.querySelectorAll('#vid-source-tabs button')].forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    $('vid-tv-fields').hidden = b.dataset.vsrc !== 'tv';
  });
});

let localVideoObjectUrl = null;
let currentVideoSourceKind = '';
let currentVideoLinkUrl = null;
let embeddedVideoReadyTimer = null;
function isYouTubeEmbed() {
  return currentVideoSourceKind === 'embed' && new URL(embeddedVideo.src).hostname === 'www.youtube.com';
}
async function embeddedVideoCommand(action, options = {}) {
  if (!isYouTubeEmbed()) throw Error('These tools are available for local files, direct video files, and YouTube previews.');
  const result = await chrome.runtime.sendMessage({ target: 'worker', type: 'embeddedVideoAction', action, options });
  if (!result || result.error) throw Error(result?.error || 'The video did not respond. Press Play and try again.');
  return result;
}
function setVideoPreviewMode(embedded) {
  if (embeddedVideoReadyTimer) clearInterval(embeddedVideoReadyTimer);
  embeddedVideoReadyTimer = null;
  vid.hidden = embedded;
  embeddedVideo.hidden = !embedded;
  $('waveform-canvas').hidden = embedded;
  for (const id of ['vid-step-back', 'vid-step-fwd', 'vid-set-start', 'vid-set-end', 'vid-thumb', 'vid-download-btn']) $(id).disabled = false;
  if (!embedded) embeddedVideo.removeAttribute('src');
}
function releaseLocalVideoUrl() {
  if (localVideoObjectUrl) URL.revokeObjectURL(localVideoObjectUrl);
  localVideoObjectUrl = null;
}
function loadLocalVideo(file) {
  if (!file) return;
  releaseLocalVideoUrl();
  localVideoObjectUrl = URL.createObjectURL(file);
  currentVideoSourceKind = 'local';
  currentVideoLinkUrl = null;
  setVideoPreviewMode(false);
  $('video-url-open-tab').hidden = true;
  vid.removeAttribute('crossorigin');
  vid.src = localVideoObjectUrl;
  $('vid-filename').value = file.name.replace(/\.[^.]+$/, '');
  $('vid-status').textContent = `Loading from PC: ${file.name}`;
  $('video-link-status').textContent = 'Local video loaded in Studio.';
  setToolsOpen(false);
  drawWaveform(file);
}
$('video-file-input').addEventListener('change', event => {
  loadLocalVideo(event.target.files?.[0]);
  event.target.value = '';
});
function setVideoLinkStatus(message) {
  $('video-link-status').textContent = message;
  $('vid-status').textContent = message;
}
vid.addEventListener('loadedmetadata', () => {
  if (currentVideoSourceKind === 'embed') return;
  $('vid-start').value = '00:00:00';
  if (Number.isFinite(vid.duration) && vid.duration > 0) $('vid-end').value = fmtTime(vid.duration);
  updateVideoDurationUI();
  const durationLabel = Number.isFinite(vid.duration) ? fmtTime(vid.duration) : 'duration unavailable';
  const message = currentVideoSourceKind === 'remote'
    ? `Video link loaded · ${durationLabel} · choose your start and end`
    : `Video file loaded · ${durationLabel} · choose your start and end`;
  if (currentVideoSourceKind === 'remote') {
    setVideoLinkStatus(message);
    setToolsOpen(false);
  } else $('vid-status').textContent = message;
});
vid.addEventListener('error', () => {
  if (currentVideoSourceKind === 'remote') {
    showEmbeddedVideo(currentVideoLinkUrl, 'The direct stream could not load. Trying an embedded preview in Studio.');
  } else if (currentVideoSourceKind === 'local') $('vid-status').textContent = 'This video file could not be opened by the browser.';
});
function parseVideoLink() {
  let url;
  try { url = new URL($('video-url-input').value.trim()); }
  catch { throw Error('Paste a valid https:// video link.'); }
  if (!['https:', 'http:'].includes(url.protocol)) throw Error('Use an http:// or https:// video link.');
  return url;
}
function videoEmbedUrl(url) {
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'youtube-nocookie.com') {
    const id = host === 'youtu.be' ? parts[0] : parts[0] === 'watch' ? url.searchParams.get('v') :
      ['shorts', 'live', 'embed'].includes(parts[0]) ? parts[1] : null;
    if (id && /^[\w-]{11}$/.test(id)) {
      const start = url.searchParams.get('t') || url.searchParams.get('start');
      const seconds = /^\d+s?$/.test(start || '') ? Number(start.replace(/s$/, '')) : 0;
      return `https://www.youtube.com/embed/${id}${seconds > 0 ? `?start=${seconds}` : ''}`;
    }
  }
  if (host === 'vimeo.com' || host === 'player.vimeo.com') {
    const id = parts.find(part => /^\d+$/.test(part));
    if (id) return `https://player.vimeo.com/video/${id}`;
  }
  if (host === 'dailymotion.com' || host === 'dai.ly') {
    const id = host === 'dai.ly' ? parts[0] : parts[0] === 'video' ? parts[1] : null;
    if (id && /^[\w-]+$/.test(id)) return `https://www.dailymotion.com/embed/video/${id}`;
  }
  if (host === 'tiktok.com' && parts.includes('video')) {
    const id = parts[parts.indexOf('video') + 1];
    if (id && /^\d+$/.test(id)) return `https://www.tiktok.com/player/v1/${id}`;
  }
  return url.href;
}
function showEmbeddedVideo(url, message = '') {
  if (!url) return;
  releaseLocalVideoUrl();
  currentVideoSourceKind = 'embed';
  currentVideoLinkUrl = url;
  vid.pause();
  vid.removeAttribute('src');
  vid.load();
  setVideoPreviewMode(true);
  const embedUrl = videoEmbedUrl(url);
  const embedHost = new URL(embedUrl).hostname;
  embeddedVideo.parentElement.dataset.embedPlatform = embedHost === 'www.tiktok.com' ? 'tiktok' : 'default';
  embeddedVideo.src = embedUrl;
  $('vid-start').value = '00:00:00';
  $('vid-end').value = '00:00:00';
  updateVideoDurationUI();
  $('video-url-open-tab').hidden = false;
  $('vid-filename').value = url.hostname.replace(/^www\./, '') + '-clip';
  $('vid-duration-badge').textContent = 'Loading video duration…';
  const embedHint = embedHost === 'www.youtube.com'
    ? 'Press Play, then select Start and End. Video tools and Download Clip work from this preview.'
    : 'If the player is blank, the site may block embedding.';
  setVideoLinkStatus(`${message ? message + ' ' : ''}Preview stays in Video. ${embedHint}`);
  if (embedHost === 'www.youtube.com') {
    let checks = 0;
    embeddedVideoReadyTimer = setInterval(async () => {
      if (!isYouTubeEmbed() || ++checks > 45) { clearInterval(embeddedVideoReadyTimer); embeddedVideoReadyTimer = null; return; }
      try {
        const info = await embeddedVideoCommand('preview');
        if (info.duration > 0) {
          if ($('vid-end').value === '00:00:00') $('vid-end').value = fmtTime(info.duration);
          updateVideoDurationUI();
          setVideoLinkStatus(`YouTube video ready · ${fmtTime(info.duration)} · choose Start and End.`);
          clearInterval(embeddedVideoReadyTimer); embeddedVideoReadyTimer = null;
        }
      } catch {}
    }, 1000);
  }
  setToolsOpen(false);
}
async function openVideoLinkInTab() {
  try {
    const url = currentVideoLinkUrl || parseVideoLink();
    await chrome.tabs.create({ url: url.href, active: true });
    setVideoLinkStatus('Video page opened. Use DECUPAT Floating Bar → Video Capture in that tab.');
  } catch (error) { setVideoLinkStatus(error.message); }
}
$('video-url-open-tab').onclick = openVideoLinkInTab;
$('video-url-load').onclick = async () => {
  try {
    const url = parseVideoLink();
    const directFile = /\.(mp4|webm|ogg|ogv|m4v)$/i.test(url.pathname);
    if (!directFile) {
      const embedHost = new URL(videoEmbedUrl(url)).hostname;
      if (embedHost === 'www.youtube.com') {
        currentVideoLinkUrl = url;
        $('video-url-open-tab').hidden = false;
        setVideoLinkStatus('Allow youtube.com in the browser prompt to preview this video in Studio.');
        const granted = await chrome.permissions.request({ origins: ['https://www.youtube.com/*'] });
        if (!granted) throw Error('YouTube permission was declined. Allow it to preview the video in Studio, or use Open source.');
        const result = await chrome.runtime.sendMessage({ target: 'worker', type: 'prepareYouTubeEmbed' });
        if (!result?.ready) throw Error(result?.error || 'YouTube preview could not be prepared. Use Open source.');
      }
      return showEmbeddedVideo(url);
    }
    releaseLocalVideoUrl();
    currentVideoSourceKind = 'remote';
    currentVideoLinkUrl = url;
    setVideoPreviewMode(false);
    vid.crossOrigin = 'anonymous';
    $('video-url-open-tab').hidden = false;
    $('vid-filename').value = decodeURIComponent(url.pathname.split('/').pop() || 'video').replace(/\.[^.]+$/, '');
    setVideoLinkStatus('Loading video link in Studio…');
    vid.src = url.href;
    vid.load();
  } catch (error) { setVideoLinkStatus(error.message); }
};
$('video-url-input').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); $('video-url-load').click(); }
});

async function drawWaveform(file) {
  try {
    const wctx = $('waveform-canvas').getContext('2d');
    wctx.clearRect(0, 0, 760, 68);
    const ac = new AudioContext();
    const buf = await ac.decodeAudioData(await file.arrayBuffer());
    const data = buf.getChannelData(0);
    const step = Math.ceil(data.length / 760);
    wctx.fillStyle = '#C94B52';
    for (let i = 0; i < 760; i++) {
      let max = 0;
      for (let j = 0; j < step; j++) max = Math.max(max, Math.abs(data[i * step + j] || 0));
      const h = Math.max(2, max * 62);
      wctx.fillRect(i, (68 - h) / 2, 1, h);
    }
    ac.close();
  } catch {}
}

async function videoTool(action, options = {}) {
  try { return await embeddedVideoCommand(action, options); }
  catch (error) { $('vid-status').textContent = error.message; showToast(error.message); return null; }
}
async function stepVideo(direction) {
  if (currentVideoSourceKind === 'embed') return videoTool('step', { direction });
  vid.pause();
  vid.currentTime = Math.max(0, Math.min(vid.duration || Infinity, vid.currentTime + direction / 30));
}
$('vid-step-back').onclick = () => stepVideo(-1);
$('vid-step-fwd').onclick = () => stepVideo(1);
async function markVideoTime(id) {
  const result = currentVideoSourceKind === 'embed' ? await videoTool('time') : { time: vid.currentTime };
  if (!result) return;
  $(id).value = fmtTime(result.time);
  updateVideoDurationUI();
}
$('vid-set-start').onclick = () => markVideoTime('vid-start');
$('vid-set-end').onclick = () => markVideoTime('vid-end');
function setVideoAudio() {
  const muted = $('vid-audio').value === 'off', volume = Number($('vid-volume').value);
  if (currentVideoSourceKind === 'embed') videoTool('audio', { muted, volume });
  else { vid.muted = muted; vid.volume = volume; }
}
$('vid-audio').onchange = setVideoAudio;
$('vid-volume').oninput = setVideoAudio;
$('vid-reframe-toggle').onchange = () => { $('reframe-guide').hidden = !$('vid-reframe-toggle').checked; };
$('vid-pan-x').oninput = () => { $('reframe-guide').style.left = (33 + Number($('vid-pan-x').value) * 0.6) + '%'; };

$('vid-sub-input').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  const text = await f.text();
  parsedSubtitles = [];
  for (const b of text.replace(/\r/g, '').split(/\n\n+/)) {
    const m = b.match(/(\d{2}:\d{2}:\d{2})[,.]\d+\s*-->\s*(\d{2}:\d{2}:\d{2})[,.]\d+\n([\s\S]+)/);
    if (m) {
      const toS = t => t.split(':').reduce((a, x) => a * 60 + Number(x), 0);
      parsedSubtitles.push({ start: toS(m[1]), end: toS(m[2]), text: m[3].trim() });
    }
  }
  showToast(`Loaded ${parsedSubtitles.length} subtitle cues.`);
});
vid.addEventListener('timeupdate', () => {
  const cue = parsedSubtitles.find(c => vid.currentTime >= c.start && vid.currentTime <= c.end);
  $('subtitle-overlay').hidden = !cue;
  if (cue) $('subtitle-overlay').textContent = cue.text;
});

$('vid-thumb').onclick = async () => {
  let dataUrl;
  if (currentVideoSourceKind === 'embed') {
    try {
      dataUrl = (await embeddedVideoCommand('thumbnail')).dataUrl;
    } catch (error) {
      if (!isYouTubeEmbed() || !error.message.includes('direct frame image')) {
        $('vid-status').textContent = error.message;
        return showToast(error.message);
      }
      try {
        const shot = await chrome.runtime.sendMessage({ target: 'worker', type: 'captureEmbeddedThumbnail' });
        if (!shot || shot.error) throw Error(shot?.error || 'The Studio screenshot was unavailable.');
        const image = new Image();
        image.src = shot.dataUrl;
        await image.decode();
        const rect = embeddedVideo.getBoundingClientRect();
        const scaleX = image.width / innerWidth, scaleY = image.height / innerHeight;
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(rect.width * scaleX);
        canvas.height = Math.round(rect.height * scaleY);
        canvas.getContext('2d').drawImage(image,
          rect.x * scaleX, rect.y * scaleY, rect.width * scaleX, rect.height * scaleY,
          0, 0, canvas.width, canvas.height);
        dataUrl = canvas.toDataURL('image/png');
      } catch (fallbackError) {
        $('vid-status').textContent = `Thumbnail failed: ${fallbackError.message}`;
        return showToast(`Thumbnail failed: ${fallbackError.message}`);
      }
    }
  } else {
    if (!vid.videoWidth) return showToast('Load a video first.');
    const c = document.createElement('canvas');
    c.width = vid.videoWidth; c.height = vid.videoHeight;
    c.getContext('2d').drawImage(vid, 0, 0);
    try { dataUrl = c.toDataURL('image/png'); }
    catch { return showToast('This video does not allow a frame image.'); }
  }
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = `${safeSegment($('vid-filename').value, 'thumbnail')}-${Date.now()}.png`;
  a.click();
};

$('vid-download-btn').onclick = async () => {
  const s = parseHMS($('vid-start').value), e = parseHMS($('vid-end').value);
  if (s === null || e === null || e <= s) return showToast('Enter valid Start and End times (HH:MM:SS).');
  if ($('vid-watermark').checked) {
    if (currentVideoSourceKind !== 'local') return showToast('Video watermark export currently supports local video files only.');
    const rawStart = $('vid-watermark-start').value.trim(), rawEnd = $('vid-watermark-end').value.trim();
    const watermarkStart = rawStart ? parseHMS(rawStart) : s, watermarkEnd = rawEnd ? parseHMS(rawEnd) : e;
    if (watermarkStart === null || watermarkEnd === null || watermarkEnd <= watermarkStart || watermarkEnd <= s || watermarkStart >= e) {
      return showToast('Enter a valid watermark interval that overlaps the clip.');
    }
    const btn = $('vid-download-btn'), progress = $('vid-export-progress');
    btn.disabled = true; btn.textContent = 'Recording clip…'; progress.hidden = false; progress.value = 0;
    $('vid-status').textContent = 'Preparing local watermarked video…';
    try {
      const result = await recordLocalWatermarkedVideo(vid, {
        start: s, end: e, watermarkStart, watermarkEnd, layers: getWatermarkComposition(),
        includeAudio: $('vid-audio').value !== 'off',
        onProgress: fraction => { progress.value = Math.min(99, Math.round(fraction * 100)); $('vid-status').textContent = `Recording watermarked video · ${progress.value}%`; }
      });
      const ext = result.mime.includes('mp4') ? 'mp4' : 'webm';
      const name = `${safeSegment($('vid-filename').value, 'decupat-clip')}.${ext}`;
      if (!(await writeToSaveFolder([activeWorkspace.name, 'videos'], name, result.blob, true))) {
        const url = URL.createObjectURL(result.blob), link = document.createElement('a');
        link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      progress.value = 100;
      $('vid-status').textContent = `Clip exported: ${name}${$('vid-audio').value !== 'off' && !result.audioCaptured ? ' · No audio track was captured.' : ''}`;
      showToast('Watermarked video exported.');
    } catch (error) { $('vid-status').textContent = `Export failed: ${error.message}`; showToast(`Export failed: ${error.message}`); }
    finally { btn.disabled = false; btn.textContent = 'Download Clip'; }
    return;
  }
  if (currentVideoSourceKind === 'embed') {
    const btn = $('vid-download-btn'), progress = $('vid-export-progress');
    btn.disabled = true; btn.textContent = 'Recording clip…';
    progress.hidden = false; progress.value = 0;
    try {
      if (!isYouTubeEmbed()) throw Error('Clip export is unavailable for this embedded player. Use Open source and Video Capture there.');
      const result = await chrome.runtime.sendMessage({
        target: 'worker', type: 'startEmbeddedVideo', start: s, end: e,
        filename: safeSegment($('vid-filename').value, 'decupat-clip'), quality: $('vid-quality').value
      });
      if (result?.error) throw Error(result.error);
      const startedAt = Date.now();
      while (true) {
        await new Promise(resolve => setTimeout(resolve, 750));
        const state = await chrome.runtime.sendMessage({ target: 'worker', type: 'status' });
        if (state?.error) throw Error(state.error);
        if (!state?.busy) {
          if (!state?.downloadId) throw Error(state?.message || 'Recording ended without a clip.');
          progress.value = 100;
          $('vid-status').textContent = state.message || 'Your clip is ready to save.';
          break;
        }
        if (state.phase === 'saving') {
          progress.value = 99;
          $('vid-status').textContent = 'Finishing your MP4…';
        } else {
          const elapsed = Math.min(e - s, Math.max(0, Number(state.elapsed) || (Date.now() - startedAt) / 1000));
          progress.value = Math.min(98, Math.round(elapsed / (e - s) * 100));
          $('vid-status').textContent = `Recording clip · ${fmtTime(elapsed)} / ${fmtTime(e - s)} · ${progress.value}%`;
        }
      }
    } catch (error) {
      $('vid-status').textContent = `Export failed: ${error.message}`;
      showToast(error.message);
    } finally { btn.disabled = false; btn.textContent = 'Download Clip'; }
    return;
  }
  if (!vid.src) return showToast('Load a local video or use Quick Popup on a supported web player.');
  if (typeof vid.captureStream !== 'function') return showToast('Direct video capture unavailable.');
  const btn = $('vid-download-btn');
  const progress = $('vid-export-progress');
  let stopTimer = null;
  btn.disabled = true; btn.textContent = 'Recording clip…';
  progress.hidden = false; progress.value = 0;
  $('vid-status').textContent = 'Seeking to clip start…';
  try {
    vid.currentTime = s;
    await new Promise(r => { vid.onseeked = r; });
    const stream = vid.captureStream();
    const mime = ['video/mp4;codecs=avc1.42001E,mp4a.40.2', 'video/mp4', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = ev => { if (ev.data.size) chunks.push(ev.data); };
    const done = new Promise(r => { rec.onstop = r; });
    rec.start(500);
    await vid.play();
    $('vid-status').textContent = `Recording ${fmtTime(s)}–${fmtTime(e)}…`;
    stopTimer = setInterval(() => {
      const elapsed = Math.max(0, vid.currentTime - s);
      progress.value = Math.min(98, Math.round(elapsed / (e - s) * 100));
      $('vid-status').textContent = `Recording clip · ${fmtTime(elapsed)} / ${fmtTime(e - s)} · ${progress.value}%`;
      if (vid.currentTime >= e || vid.ended) { clearInterval(stopTimer); vid.pause(); if (rec.state !== 'inactive') rec.stop(); }
    }, 150);
    await done;
    $('vid-status').textContent = 'Encoding and saving clip…';
    const ext = mime?.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: mime || 'video/mp4' });
    const fname = `${safeSegment($('vid-filename').value, 'decupat-clip')}.${ext}`;
    if (await writeToSaveFolder([activeWorkspace.name, 'videos'], fname, blob, true)) {
      showToast(`Saved to ${activeWorkspace.name}/videos/${fname}`);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = fname; a.click();
      showToast('Clip exported.');
    }
    progress.value = 100;
    $('vid-status').textContent = `Clip saved: ${fname}`;
  } catch (err) {
    $('vid-status').textContent = `Export failed: ${err.message}`;
    showToast('Export failed: ' + err.message);
  } finally {
    if (stopTimer) clearInterval(stopTimer);
    btn.disabled = false; btn.textContent = 'Download Clip';
  }
};

$('vid-save-lib').onclick = async () => {
  await DecupatDB.putOne('items', {
    id: 'vid-' + crypto.randomUUID().slice(0, 8),
    workspaceId: activeWorkspace.id,
    type: 'video',
    title: $('vid-filename').value.trim() || 'Video Clip',
    platform: 'Video Studio',
    client: activeWorkspace.branding.clientName,
    meta: { start: $('vid-start').value, end: $('vid-end').value, quality: $('vid-quality').value, sourceUrl: currentVideoLinkUrl?.href || '', sourceKind: currentVideoSourceKind },
    createdAt: new Date().toISOString()
  });
  showToast('Clip metadata saved to Projects.');
};

$('tv-save-btn').onclick = async () => {
  const title = $('vid-filename').value.trim() || $('tv-show').value.trim() || 'TV Clip';
  await DecupatDB.putOne('items', {
    id: 'tv-' + crypto.randomUUID().slice(0, 8),
    workspaceId: activeWorkspace.id,
    type: 'tv',
    title,
    platform: $('tv-channel').value.trim() || 'TV',
    author: $('tv-show').value.trim(),
    sourceUrl: $('tv-url').value.trim(),
    meta: { mode: $('tv-mode').value, start: $('vid-start').value, end: $('vid-end').value },
    client: activeWorkspace.branding.clientName,
    createdAt: new Date().toISOString()
  });
  showToast('TV clip logged to Projects.');
};

// --- Canvas Rendering (Capture Studio & Branding Live Preview) ---
const canvas = $('studio-canvas');
const ctx = canvas.getContext('2d');
const PRESETS = {
  'gunmetal-square': [1080, 1440, 'square'],
  'gunmetal-portrait': [1080, 1890, 'portrait'],
  'ig-square': [1080, 1080, 'square'],
  'ig-portrait': [1080, 1350, 'portrait'],
  'ig-stories': [1080, 1920, 'story'],
  'ig-reels': [1080, 1920, 'other'],
  'tiktok': [1080, 1920, 'other'],
  'fb-stories': [1080, 1920, 'other'],
  'li-square': [1200, 1200, 'square'],
  'li-land': [1200, 627, 'other'],
  'x-land': [1600, 900, 'other'],
  'landscape-hd': [1920, 1080, 'landscape'],
  'yt-thumb': [1280, 720, 'other']
};

function loadImg(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
}

function socialPlatformLabel(host = '') {
  const value = host.toLowerCase();
  if (value.includes('linkedin')) return 'LinkedIn';
  if (value.includes('facebook')) return 'Facebook';
  if (value === 'x.com' || value.includes('twitter')) return 'X';
  if (value.includes('instagram')) return 'Instagram';
  if (value.includes('threads')) return 'Threads';
  if (value.includes('bsky') || value.includes('bluesky')) return 'Bluesky';
  if (value.includes('reddit')) return 'Reddit';
  if (value.includes('tiktok')) return 'TikTok';
  if (value.includes('substack')) return 'Substack';
  return host.replace(/^www\./, '') || 'Social post';
}

function wrapCleanCardLines(ctx, value, maxWidth, maxLines = 320) {
  const lines = [];
  const paragraphs = String(value || '').replace(/\r/g, '').split('\n');
  for (const paragraph of paragraphs) {
    if (lines.length >= maxLines) break;
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (!words.length) {
      if (lines.length && lines.at(-1) !== '') lines.push('');
      continue;
    }
    let line = '';
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > maxWidth) {
        lines.push(line);
        line = word;
        if (lines.length >= maxLines) break;
      } else {
        line = next;
      }
    }
    if (line && lines.length < maxLines) lines.push(line);
  }
  if (lines.length >= maxLines) lines[maxLines - 1] = lines[maxLines - 1].replace(/[.,;:!?]?$/, '…');
  return lines;
}

function drawCleanCardText(ctx, lines, x, y, lineHeight) {
  for (const line of lines) {
    if (line) ctx.fillText(line, x, y);
    y += lineHeight;
  }
  return y;
}

async function buildCleanPostCard(rawImg, payload, mediaBounds = null) {
  const postText = (payload.text || '').trim();
  const author = (payload.author || socialPlatformLabel(payload.platform)).trim();
  const platform = socialPlatformLabel(payload.platform);
  const engagements = [...new Set(payload.engagements || [])].slice(0, 12);
  const sourceHost = (() => { try { return new URL(payload.sourceUrl).hostname.replace(/^www\./, ''); } catch { return payload.platform || ''; } })();
  const aspectHint = Number(payload.postBox?.mediaBounds?.aspect || 0);
  const hasMedia = !!(mediaBounds && rawImg && mediaBounds.maxBottom > mediaBounds.minTop + 20);
  const landscape = hasMedia && aspectHint >= 1.15 && postText.length <= 900 && postText.split('\n').length <= 12;
  const width = landscape ? 1600 : 1080;
  const pad = landscape ? 56 : 64;
  const textLength = postText.length;
  const fontSize = textLength > 6000 ? 27 : textLength > 2800 ? 31 : landscape ? 35 : 39;
  const lineHeight = Math.round(fontSize * 1.42);
  const headerH = 104;
  const footerH = engagements.length ? 138 : sourceHost ? 72 : 36;
  const mediaTop = hasMedia ? Math.max(0, Math.floor(mediaBounds.minTop)) : 0;
  const mediaBottom = hasMedia ? Math.min(rawImg.naturalHeight, Math.ceil(mediaBounds.maxBottom)) : 0;
  const mediaLeft = hasMedia ? Math.max(0, Math.floor(mediaBounds.minLeft || 0)) : 0;
  const mediaRight = hasMedia ? Math.min(rawImg.naturalWidth, Math.ceil(mediaBounds.maxRight || rawImg.naturalWidth)) : 0;
  const mediaSourceH = Math.max(0, mediaBottom - mediaTop);
  const mediaSourceW = Math.max(1, mediaRight - mediaLeft);
  const measure = document.createElement('canvas').getContext('2d');
  measure.font = `400 ${fontSize}px "Segoe UI", Arial, sans-serif`;

  let textWidth;
  let mediaWidth;
  let mediaHeight = 0;
  let height;
  let bodyHeight;
  let lines;
  if (landscape) {
    textWidth = 560;
    mediaWidth = width - pad - textWidth - 56;
    mediaHeight = hasMedia ? Math.round(mediaSourceH * (mediaWidth / mediaSourceW)) : 0;
    lines = wrapCleanCardLines(measure, postText, textWidth, 220);
    const textBlockH = headerH + Math.max(lineHeight, lines.length * lineHeight);
    bodyHeight = Math.max(pad + textBlockH, mediaHeight);
    height = Math.min(16000, Math.max(560, bodyHeight + footerH + pad));
  } else {
    textWidth = width - pad * 2;
    mediaWidth = width;
    mediaHeight = hasMedia ? Math.round(mediaSourceH * (mediaWidth / mediaSourceW)) : 0;
    lines = wrapCleanCardLines(measure, postText, textWidth, 320);
    const textBlockH = Math.max(lineHeight, lines.length * lineHeight);
    const maxMediaHeight = Math.max(0, 16000 - (pad * 2 + headerH + textBlockH + 42 + footerH));
    mediaHeight = Math.min(mediaHeight, maxMediaHeight);
    bodyHeight = headerH + textBlockH + (hasMedia ? 42 + mediaHeight : 0);
    height = Math.min(16000, Math.max(320, pad + bodyHeight + footerH + pad));
  }

  const card = document.createElement('canvas');
  card.width = width;
  card.height = Math.ceil(height);
  const c = card.getContext('2d');
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.fillStyle = '#FFFFFF';
  c.fillRect(0, 0, card.width, card.height);

  const initials = author.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join('') || '•';
  const headerX = pad;
  const headerY = pad;
  c.fillStyle = '#111827';
  c.beginPath();
  c.arc(headerX + 34, headerY + 34, 34, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = '#FFFFFF';
  c.font = '700 25px "Segoe UI", Arial, sans-serif';
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(initials, headerX + 34, headerY + 35);
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = '#111827';
  c.font = '700 31px "Segoe UI", Arial, sans-serif';
  c.fillText(author.slice(0, 60), headerX + 88, headerY + 29);
  c.fillStyle = '#6B7280';
  c.font = '500 23px "Segoe UI", Arial, sans-serif';
  const contextLine = [platform, payload.postDate].filter(Boolean).join(' · ');
  c.fillText(contextLine.slice(0, 95), headerX + 88, headerY + 66);

  c.fillStyle = '#111827';
  c.font = `400 ${fontSize}px "Segoe UI", Arial, sans-serif`;
  let textY = headerY + headerH + fontSize;
  drawCleanCardText(c, lines, headerX, textY, lineHeight);

  if (hasMedia) {
    if (landscape) {
      const mx = pad + textWidth + 56;
      const my = 0;
      c.drawImage(rawImg, mediaLeft, mediaTop, mediaSourceW, mediaSourceH, mx, my, mediaWidth, mediaHeight);
    } else {
      const my = pad + headerH + Math.max(lineHeight, lines.length * lineHeight) + 42;
      const available = Math.max(0, card.height - footerH - pad - my);
      const drawH = Math.min(mediaHeight, available);
      if (drawH > 0) {
        c.drawImage(rawImg, mediaLeft, mediaTop, mediaSourceW, mediaSourceH, 0, my, mediaWidth, drawH);
      }
    }
  }

  const footerY = card.height - footerH - pad;
  c.strokeStyle = '#E5E7EB';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(pad, footerY);
  c.lineTo(card.width - pad, footerY);
  c.stroke();
  c.fillStyle = '#4B5563';
  c.font = '600 20px "Segoe UI", Arial, sans-serif';
  if (engagements.length) {
    const engagementLines = wrapCleanCardLines(c, engagements.join('   ·   '), card.width - pad * 2, 3);
    drawCleanCardText(c, engagementLines, pad, footerY + 34, 27);
  }
  c.fillStyle = '#6B7280';
  c.font = '500 19px "Segoe UI", Arial, sans-serif';
  c.textAlign = 'right';
  c.fillText(sourceHost.slice(0, 70), card.width - pad, footerY + footerH - 14);
  c.textAlign = 'left';

  payload.cardOrientation = landscape ? 'landscape' : 'portrait';
  return loadImg(card.toDataURL('image/png'));
}

function parseSurfaceColor(value) {
  const fallback = { r: 255, g: 255, b: 255 };
  const text = String(value || '').trim();
  const rgb = text.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/i);
  if (rgb) return { r: Math.min(255, Number(rgb[1])), g: Math.min(255, Number(rgb[2])), b: Math.min(255, Number(rgb[3])) };
  const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (!hex) return fallback;
  const full = hex.length === 3 ? [...hex].map(char => char + char).join('') : hex;
  return { r: parseInt(full.slice(0, 2), 16), g: parseInt(full.slice(2, 4), 16), b: parseInt(full.slice(4, 6), 16) };
}

function isDarkSurface(value) {
  const { r, g, b } = parseSurfaceColor(value);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 145;
}

function drawRoundedImage(ctx, image, source, target, radius = 0) {
  ctx.save();
  if (radius > 0) {
    const r = Math.min(radius, target.w / 2, target.h / 2);
    ctx.beginPath();
    ctx.roundRect(target.x, target.y, target.w, target.h, r);
    ctx.clip();
  }
  ctx.drawImage(image, source.x, source.y, source.w, source.h, target.x, target.y, target.w, target.h);
  ctx.restore();
}

async function buildCleanScreenshot(rawImg, payload, mediaBounds = null, avatarBounds = null) {
  const width = 1080;
  const pad = 52;
  const contentWidth = width - pad * 2;
  const postText = String(payload.text || '').trim();
  const author = String(payload.author || 'Post author').trim();
  const handle = String(payload.handle || '').trim();
  const metadata = [handle, payload.postDate].filter(Boolean).join(' · ');
  const engagements = [...new Set((payload.engagements || []).map(value => String(value).trim()).filter(Boolean))].slice(0, 12);
  const dark = isDarkSurface(payload.bgColor);
  const colors = dark
    ? { bg: '#050505', text: '#F2F2F2', muted: '#A7A7A7', rule: '#2B2B2B', avatar: '#242424' }
    : { bg: '#FFFFFF', text: '#171A21', muted: '#667085', rule: '#E4E7EC', avatar: '#151B2A' };

  const hasMedia = !!(rawImg && mediaBounds && mediaBounds.maxBottom > mediaBounds.minTop + 20 && mediaBounds.maxRight > mediaBounds.minLeft + 20);
  const mediaSource = hasMedia ? {
    x: Math.max(0, Math.floor(mediaBounds.minLeft)),
    y: Math.max(0, Math.floor(mediaBounds.minTop)),
    w: Math.max(1, Math.min(rawImg.naturalWidth, Math.ceil(mediaBounds.maxRight)) - Math.max(0, Math.floor(mediaBounds.minLeft))),
    h: Math.max(1, Math.min(rawImg.naturalHeight, Math.ceil(mediaBounds.maxBottom)) - Math.max(0, Math.floor(mediaBounds.minTop)))
  } : null;
  const avatarSource = avatarBounds && rawImg ? {
    x: Math.max(0, Math.floor(avatarBounds.left)),
    y: Math.max(0, Math.floor(avatarBounds.top)),
    w: Math.max(1, Math.min(rawImg.naturalWidth, Math.ceil(avatarBounds.right)) - Math.max(0, Math.floor(avatarBounds.left))),
    h: Math.max(1, Math.min(rawImg.naturalHeight, Math.ceil(avatarBounds.bottom)) - Math.max(0, Math.floor(avatarBounds.top)))
  } : null;

  const textLength = postText.length;
  let fontSize = textLength > 6500 ? 26 : textLength > 3000 ? 30 : 38;
  let lineHeight = Math.round(fontSize * 1.42);
  const measure = document.createElement('canvas').getContext('2d');
  let lines = [];
  let mediaWidth = contentWidth;
  let mediaHeight = mediaSource ? Math.round(mediaSource.h * (mediaWidth / mediaSource.w)) : 0;
  const headerHeight = 84;
  const headerGap = postText ? 30 : 12;
  const mediaGap = mediaSource ? 36 : 0;
  const engagementGap = engagements.length ? 34 : 0;
  const footerLineHeight = 28;
  let engagementLines = [];
  let calculatedHeight = 0;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    lineHeight = Math.round(fontSize * 1.42);
    measure.font = `400 ${fontSize}px "Segoe UI", Arial, sans-serif`;
    lines = wrapCleanCardLines(measure, postText, contentWidth, 500);
    measure.font = '600 21px "Segoe UI", Arial, sans-serif';
    engagementLines = engagements.length ? wrapCleanCardLines(measure, engagements.join('   ·   '), contentWidth, 3) : [];
    calculatedHeight = pad + headerHeight + headerGap
      + (lines.length ? lines.length * lineHeight : 0)
      + mediaGap + mediaHeight
      + engagementGap + (engagementLines.length ? 24 + engagementLines.length * footerLineHeight : 0)
      + pad;
    if (calculatedHeight <= 16000 || fontSize <= 22) break;
    fontSize -= 2;
  }

  if (calculatedHeight > 16000 && lines.length) {
    const fixedHeight = calculatedHeight - lines.length * lineHeight;
    const maxTextLines = Math.max(1, Math.floor((16000 - fixedHeight) / lineHeight));
    if (maxTextLines < lines.length) {
      lines = lines.slice(0, maxTextLines);
      lines[lines.length - 1] = lines[lines.length - 1].replace(/[.,;:!?]?$/, '…');
      calculatedHeight = fixedHeight + lines.length * lineHeight;
    }
  }
  if (calculatedHeight > 16000 && mediaHeight > 0) {
    const fixedHeight = calculatedHeight - mediaHeight;
    mediaHeight = Math.max(160, 16000 - fixedHeight);
    mediaWidth = Math.min(contentWidth, Math.round(mediaSource.w * (mediaHeight / mediaSource.h)));
    calculatedHeight = fixedHeight + mediaHeight;
  }
  const height = Math.max(260, Math.min(16000, Math.ceil(calculatedHeight)));
  const card = document.createElement('canvas');
  card.width = width;
  card.height = height;
  const c = card.getContext('2d');
  c.imageSmoothingEnabled = true;
  c.imageSmoothingQuality = 'high';
  c.fillStyle = colors.bg;
  c.fillRect(0, 0, width, height);

  const avatarSize = 72;
  if (avatarSource && avatarSource.w > 8 && avatarSource.h > 8) {
    const side = Math.min(avatarSource.w, avatarSource.h);
    const ax = avatarSource.x + (avatarSource.w - side) / 2;
    const ay = avatarSource.y + (avatarSource.h - side) / 2;
    c.save();
    c.beginPath();
    c.arc(pad + avatarSize / 2, pad + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
    c.clip();
    c.drawImage(rawImg, ax, ay, side, side, pad, pad, avatarSize, avatarSize);
    c.restore();
  } else {
    const initials = author.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase()).join('') || '•';
    c.fillStyle = colors.avatar;
    c.beginPath();
    c.arc(pad + avatarSize / 2, pad + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#FFFFFF';
    c.font = '700 25px "Segoe UI", Arial, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(initials, pad + avatarSize / 2, pad + avatarSize / 2 + 1);
  }

  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillStyle = colors.text;
  c.font = '700 30px "Segoe UI", Arial, sans-serif';
  c.fillText(author.slice(0, 70), pad + avatarSize + 20, pad + 31);
  if (metadata) {
    c.fillStyle = colors.muted;
    c.font = '500 22px "Segoe UI", Arial, sans-serif';
    c.fillText(metadata.slice(0, 105), pad + avatarSize + 20, pad + 64);
  }

  let y = pad + headerHeight + headerGap;
  if (lines.length) {
    c.fillStyle = colors.text;
    c.font = `400 ${fontSize}px "Segoe UI", Arial, sans-serif`;
    drawCleanCardText(c, lines, pad, y + fontSize, lineHeight);
    y += lines.length * lineHeight;
  }

  if (mediaSource && mediaHeight > 0) {
    y += mediaGap;
    drawRoundedImage(c, rawImg, mediaSource, { x: pad + (contentWidth - mediaWidth) / 2, y, w: mediaWidth, h: mediaHeight }, 18);
    y += mediaHeight;
  }

  if (engagementLines.length) {
    y += engagementGap;
    c.strokeStyle = colors.rule;
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(pad, y);
    c.lineTo(width - pad, y);
    c.stroke();
    c.fillStyle = colors.muted;
    c.font = '600 21px "Segoe UI", Arial, sans-serif';
    drawCleanCardText(c, engagementLines, pad, y + 38, footerLineHeight);
  }

  payload.cardOrientation = height > width ? 'portrait' : 'landscape';
  return loadImg(card.toDataURL('image/png'));
}

function getFooterHeightForFormat(b, fmtKey, customFooterImg, canvasWidth) {
  if (!b.footerEnabled) return 0;
  if (customFooterImg && b.footerImageFit === 'auto-height') {
    return Math.max(60, Math.round(canvasWidth * (customFooterImg.naturalHeight / Math.max(1, customFooterImg.naturalWidth))));
  }
  const map = b.footerHeights || { square: 240, portrait: 270, auto: 270, other: 270 };
  return Number(map[fmtKey] || b.footerHeight || (fmtKey === 'portrait' ? 270 : 240));
}

function wrapPostNoteText(ctx, text, maxWidth) {
  const lines = [];
  for (const paragraph of String(text).split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) { line = candidate; continue; }
      if (line) { lines.push(line); line = ''; }
      for (const char of word) {
        if (line && ctx.measureText(line + char).width > maxWidth) { lines.push(line); line = ''; }
        line += char;
      }
    }
    lines.push(line);
  }
  return lines;
}

async function drawBrandedComposition(targetCanvas, targetCtx, opts) {
  const { img, presetKey, mode, fitMode, b, forExport, anns = [], cropSel = null, sampleBg = null, customBackground = null, customBackgroundImage = null, instagramSquareSafe = false, isSocialPost = false, postBranding = null, story = null, transform = { zoom: 1, x: 0, y: 0 } } = opts;
  const socialBranding = isSocialPost && postBranding?.enabled;
  let customFooterImg = null;
  if (mode === 'branded' && (b.footerEnabled || socialBranding) && b.footerImageDataUrl) {
    try { customFooterImg = await loadImg(b.footerImageDataUrl); } catch {}
  }

  let w = 1080, h = 1350, fmtKey = 'portrait';
  if (presetKey === 'original' && img) {
    w = img.naturalWidth;
    h = img.naturalHeight;
    fmtKey = 'auto';
  } else if (presetKey === 'auto') {
    w = socialBranding ? 1200 : isSocialPost && img ? img.naturalWidth + 6 : 1080;
    fmtKey = 'auto';
  } else if (presetKey === 'custom') {
    w = Math.max(200, Number($('ss-custom-w').value) || 1080);
    h = Math.max(200, Number($('ss-custom-h').value) || 1080);
    fmtKey = 'other';
  } else if (PRESETS[presetKey]) {
    [w, h, fmtKey] = PRESETS[presetKey];
  }

  let footerH = socialBranding ? Math.max(120, Math.min(720, Number(postBranding.boxHeight) || 720))
    : mode === 'branded' ? getFooterHeightForFormat(b, fmtKey, customFooterImg, w) : 0;
  let headerH = mode === 'branded' && b.headerEnabled ? Math.max(0, Math.min(720, Number(b.headerHeight ?? 200))) : 0;
  if (socialBranding && postBranding.note?.trim()) {
    const estimatedLines = Math.ceil(postBranding.note.trim().length / (postBranding.logoPosition === 'center' ? 85 : 42));
    footerH = Math.min(720, Math.max(footerH, estimatedLines * (Number(postBranding.textSize) || 34) * 1.35 + 100));
  }
  if (socialBranding && presetKey !== 'auto' && presetKey !== 'gunmetal-square' && presetKey !== 'gunmetal-portrait') {
    footerH = Math.min(footerH, Math.max(120, Math.floor(h * 0.32)));
  }

  if (presetKey === 'original' && img) {
    h += footerH + headerH;
  } else if (presetKey === 'auto' && img) {
    const inset = isSocialPost ? 3 : 0;
    const adaptedContentH = Math.max(100, Math.round((w - inset * 2) * (img.naturalHeight / Math.max(1, img.naturalWidth))) + inset * 2);
    h = adaptedContentH + footerH + headerH;
  }
  headerH = Math.min(headerH, Math.max(0, h - footerH - 100));

  targetCanvas.width = w;
  targetCanvas.height = h;
  targetCtx.imageSmoothingEnabled = true;
  targetCtx.imageSmoothingQuality = 'high';

  const bgType = customBackgroundImage ? 'capture-image' : customBackground ? 'solid' : mode === 'branded' ? (b.bgType || 'solid') : 'original';
  const effectiveBg = customBackground || (bgType === 'original' ? (sampleBg || '#FFFFFF') : (b.bgColor || '#FFFFFF'));
  if (bgType === 'linear') {
    const g = targetCtx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, effectiveBg); g.addColorStop(1, b.bgColor2 || '#E5E2E0');
    targetCtx.fillStyle = g;
  } else if (bgType === 'radial') {
    const g = targetCtx.createRadialGradient(w / 2, h / 2, 20, w / 2, h / 2, Math.max(w, h) / 2);
    g.addColorStop(0, effectiveBg); g.addColorStop(1, b.bgColor2 || '#E5E2E0');
    targetCtx.fillStyle = g;
  } else if (bgType !== 'transparent') {
    targetCtx.fillStyle = effectiveBg;
  }
  if (bgType !== 'transparent') targetCtx.fillRect(0, 0, w, h);
  let backgroundImage = null;
  if (bgType === 'capture-image') backgroundImage = customBackgroundImage;
  else if (bgType === 'image' && b.bgImageDataUrl) {
    try { backgroundImage = await loadImg(b.bgImageDataUrl); } catch {}
  } else if (bgType === 'blur') backgroundImage = img;
  if (backgroundImage) {
    const bgFit = bgType === 'blur' || bgType === 'capture-image' ? 'cover' : (b.bgImageFit || 'cover');
    const factor = bgFit === 'contain'
      ? Math.min(w / backgroundImage.naturalWidth, h / backgroundImage.naturalHeight)
      : Math.max(w / backgroundImage.naturalWidth, h / backgroundImage.naturalHeight);
    const blur = bgType === 'blur' ? Math.max(0, Math.min(80, Number(b.bgBlur ?? 25))) : 0;
    const bleed = blur ? 1 + blur * 4 / Math.max(1, Math.min(w, h)) : 1;
    const bw = backgroundImage.naturalWidth * factor * bleed, bh = backgroundImage.naturalHeight * factor * bleed;
    targetCtx.save();
    targetCtx.globalAlpha = bgType === 'capture-image' ? 1 : Math.max(0, Math.min(1, Number(b.bgOpacity ?? 1)));
    if (blur) targetCtx.filter = `blur(${blur}px)`;
    targetCtx.drawImage(backgroundImage, (w - bw) / 2, (h - bh) / 2, bw, bh);
    targetCtx.restore();
  }

  if (headerH > 0) {
    targetCtx.fillStyle = b.headerColor || '#292F36';
    targetCtx.fillRect(0, 0, w, headerH);
    if (b.headerImageDataUrl) {
      try {
        const headerImage = await loadImg(b.headerImageDataUrl);
        const factor = b.headerImageFit === 'cover' ? Math.max(w / headerImage.naturalWidth, headerH / headerImage.naturalHeight)
          : Math.min(w / headerImage.naturalWidth, headerH / headerImage.naturalHeight);
        const dw = headerImage.naturalWidth * factor, dh = headerImage.naturalHeight * factor;
        targetCtx.save(); targetCtx.beginPath(); targetCtx.rect(0, 0, w, headerH); targetCtx.clip();
        targetCtx.drawImage(headerImage, (w - dw) / 2, (headerH - dh) / 2, dw, dh); targetCtx.restore();
      } catch {}
    }
    let logoW = 0;
    if (b.headerLogoEnabled && b.logoDataUrl) {
      try {
        const headerLogo = await loadImg(b.logoDataUrl);
        const scale = Math.min(w * .22 / headerLogo.naturalWidth, headerH * .6 / headerLogo.naturalHeight);
        logoW = headerLogo.naturalWidth * scale; const logoH = headerLogo.naturalHeight * scale;
        targetCtx.save(); targetCtx.globalAlpha = Number(b.logoOpacity ?? 1);
        targetCtx.drawImage(headerLogo, 36, (headerH - logoH) / 2, logoW, logoH); targetCtx.restore();
      } catch {}
    }
    if (b.headerText?.trim()) {
      targetCtx.save(); targetCtx.fillStyle = b.headerTextColor || '#ffffff'; targetCtx.textAlign = 'left'; targetCtx.textBaseline = 'middle';
      targetCtx.font = `600 ${Math.max(14, Math.min(42, Math.floor(headerH * .25)))}px system-ui, sans-serif`;
      const textX = logoW ? 56 + logoW : 36;
      targetCtx.fillText(b.headerText.trim().slice(0, 180), textX, headerH / 2, Math.max(1, w - textX - 36));
      targetCtx.restore();
    }
  }

  const useCover = presetKey !== 'auto' && presetKey !== 'original' && fitMode === 'cover';
  const pad = presetKey === 'original' ? 0 : isSocialPost ? 3 : (presetKey === 'auto' || mode === 'native' || mode === 'unbranded' || useCover) ? 0 : Number(b.padding || 0);
  const contentH = Math.max(100, h - footerH);
  const storyActive = !!story && ['ig-stories', 'ig-reels', 'tiktok', 'fb-stories'].includes(presetKey);
  const storyLogoUrl = storyActive && story.logoEnabled ? (b.storyLogoDataUrl || b.logoDataUrl || '') : '';
  let storyLogoImage = null;
  if (storyLogoUrl) { try { storyLogoImage = await loadImg(storyLogoUrl); } catch {} }
  const storyPosition = storyActive && ['top', 'center', 'bottom'].includes(story.position) ? story.position : 'center';
  const logoSide = story?.logoPosition === 'top' || story?.logoPosition === 'bottom'
    ? story.logoPosition : storyPosition === 'bottom' ? 'top' : 'bottom';
  const storyLogoBand = storyLogoImage ? Math.min((contentH - headerH) * .22, 360) : 0;
  const protectSquare = instagramSquareSafe && presetKey === 'ig-portrait' && fitMode === 'contain';
  const safeTop = protectSquare ? Math.max(0, (h - w) / 2) : 0;
  const imageTop = Math.max(headerH + (storyLogoBand && logoSide === 'top' ? storyLogoBand : 0), safeTop);
  const imageBottom = Math.min(contentH - (storyLogoBand && logoSide === 'bottom' ? storyLogoBand : 0), protectSquare ? h - safeTop : h);
  let drawRect = null;

  if (img) {
    const availW = Math.max(50, w - pad * 2);
    const availH = Math.max(50, imageBottom - imageTop - pad * 2);
    const baseScale = useCover
      ? Math.max(availW / img.naturalWidth, availH / img.naturalHeight)
      : Math.min(availW / img.naturalWidth, availH / img.naturalHeight);
    const scale = baseScale * (transform.zoom || 1);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    const dx = (w - dw) / 2 + (transform.x || 0);
    const alignedY = storyPosition === 'top' ? imageTop + pad : storyPosition === 'bottom'
      ? imageBottom - pad - dh : imageTop + (imageBottom - imageTop - dh) / 2;
    const dy = alignedY + (transform.y || 0);
    drawRect = { dx, dy, dw, dh, contentH };
    targetCtx.save();
    targetCtx.beginPath();
    targetCtx.rect(0, imageTop, w, imageBottom - imageTop);
    targetCtx.clip();
    targetCtx.drawImage(img, dx, dy, dw, dh);
    targetCtx.restore();
  } else {
    targetCtx.fillStyle = '#777A80';
    targetCtx.font = '500 24px Inter, Segoe UI, sans-serif';
    targetCtx.textAlign = 'center';
    targetCtx.fillText('Capture an image, post, or article from the Floating Bar', w / 2, headerH + (contentH - headerH) / 2);
  }

  if (storyLogoImage && storyLogoBand) {
    const maxW = w * .4, maxH = storyLogoBand * .45;
    const logoScale = Math.min(maxW / storyLogoImage.naturalWidth, maxH / storyLogoImage.naturalHeight);
    const logoW = storyLogoImage.naturalWidth * logoScale, logoH = storyLogoImage.naturalHeight * logoScale;
    const bandTop = logoSide === 'top' ? headerH : contentH - storyLogoBand;
    targetCtx.save();
    targetCtx.drawImage(storyLogoImage, (w - logoW) / 2, bandTop + (storyLogoBand - logoH) / 2, logoW, logoH);
    targetCtx.restore();
  }

  for (const a of anns) {
    targetCtx.save();
    if (a.type === 'blur') { targetCtx.fillStyle = 'rgba(37,39,43,0.9)'; targetCtx.fillRect(a.x, a.y, a.w, a.h); }
    else if (a.type === 'rect') { targetCtx.strokeStyle = a.color; targetCtx.lineWidth = 6; targetCtx.strokeRect(a.x, a.y, a.w, a.h); }
    else if (a.type === 'highlight') { targetCtx.fillStyle = a.color + '55'; targetCtx.fillRect(a.x, a.y, a.w, a.h); }
    else if (a.type === 'arrow') { targetCtx.strokeStyle = a.color; targetCtx.lineWidth = 6; targetCtx.beginPath(); targetCtx.moveTo(a.x, a.y); targetCtx.lineTo(a.x + a.w, a.y + a.h); targetCtx.stroke(); }
    else if (a.type === 'text') { targetCtx.fillStyle = a.color; targetCtx.font = '700 34px Inter, Segoe UI, sans-serif'; targetCtx.fillText(a.text || 'Note', a.x, a.y); }
    targetCtx.restore();
  }

  // Footer placed strictly BELOW content (never over content)
  if (footerH > 0) {
    const fy = h - footerH;
    targetCtx.fillStyle = b.footerColor || '#292F36';
    targetCtx.fillRect(0, fy, w, footerH);
    if (customFooterImg) {
      const fit = b.footerImageFit || 'cover';
      const fScale = fit === 'contain'
        ? Math.min(w / customFooterImg.naturalWidth, footerH / customFooterImg.naturalHeight)
        : Math.max(w / customFooterImg.naturalWidth, footerH / customFooterImg.naturalHeight);
      const fw = customFooterImg.naturalWidth * fScale;
      const fh = customFooterImg.naturalHeight * fScale;
      targetCtx.save();
      targetCtx.beginPath(); targetCtx.rect(0, fy, w, footerH); targetCtx.clip();
      targetCtx.drawImage(customFooterImg, (w - fw) / 2, fy + (footerH - fh) / 2, fw, fh);
      targetCtx.restore();
    }
  }

  // Social branding never inserts a logo unless the user enables the uploaded logo.
  let socialLogoBounds = null;
  const logoSource = (!socialBranding || postBranding.logoEnabled) ? (b.logoDataUrl || '') : '';
  if (mode === 'branded' && logoSource && !(storyLogoImage && !footerH)) {
    try {
      const logoImg = await loadImg(logoSource);
      const pct = Math.min(40, Math.max(5, Number(b.logoWidthPct ?? 40))) / 100;
      const maxW = w * pct;
      const maxH = footerH ? footerH * (socialBranding ? 0.24 : 0.72) : h * 0.2;
      const lScale = Math.min(maxW / logoImg.naturalWidth, maxH / logoImg.naturalHeight);
      const lw = logoImg.naturalWidth * lScale;
      const lh = logoImg.naturalHeight * lScale;
      let lx = (w - lw) / 2;
      let ly = footerH ? (h - footerH) + (footerH - lh) / 2 : h - lh - 32;
      if (socialBranding) {
        const position = postBranding.logoPosition || 'left-center';
        lx = position === 'right-center' ? w - lw - 40 : position === 'center' ? (w - lw) / 2 : 40;
        ly = h - footerH + (footerH - lh) / 2;
        socialLogoBounds = { x: lx, y: ly, w: lw, h: lh };
      } else {
        if (b.logoPosition === 'top-center') ly = 32;
        if (b.logoPosition === 'bottom-left') lx = 40;
        if (b.logoPosition === 'bottom-right') lx = w - lw - 40;
      }
      targetCtx.save();
      targetCtx.globalAlpha = Number(b.logoOpacity ?? 1);
      targetCtx.drawImage(logoImg, lx, ly, lw, lh);
      targetCtx.restore();
    } catch {}
  }

  if (socialBranding && postBranding.note?.trim()) {
    const note = postBranding.note.trim().slice(0, 500);
    const position = postBranding.logoPosition || 'left-center';
    const area = { left: 48, right: w - 48, top: h - footerH + 40, bottom: h - 32 };
    if (socialLogoBounds) {
      if (position === 'left-center') area.left = socialLogoBounds.x + socialLogoBounds.w + 36;
      if (position === 'right-center') area.right = socialLogoBounds.x - 36;
      if (position === 'center') area.bottom = socialLogoBounds.y - 24;
    }
    const areaWidth = Math.max(20, area.right - area.left);
    const areaHeight = Math.max(20, area.bottom - area.top);
    const align = ['left', 'center', 'right'].includes(postBranding.textAlign) ? postBranding.textAlign : 'left';
    let fontSize = Math.min(64, Math.max(16, Number(postBranding.textSize) || 34));
    let lines, lineHeight;
    targetCtx.save();
    do {
      targetCtx.font = `${postBranding.textBold ? 700 : 500} ${fontSize}px system-ui, Segoe UI, sans-serif`;
      lines = wrapPostNoteText(targetCtx, note, areaWidth);
      lineHeight = Math.ceil(fontSize * 1.3);
      if (lines.length * lineHeight <= areaHeight || fontSize <= 12) break;
      fontSize -= 1;
    } while (true);
    targetCtx.beginPath();
    targetCtx.rect(area.left, area.top, areaWidth, areaHeight);
    targetCtx.clip();
    targetCtx.fillStyle = postBranding.textColor || '#FFFFFF';
    targetCtx.textAlign = align;
    targetCtx.textBaseline = 'top';
    const textX = align === 'right' ? area.right : align === 'center' ? (area.left + area.right) / 2 : area.left;
    lines.forEach((line, index) => targetCtx.fillText(line, textX, area.top + index * lineHeight));
    targetCtx.restore();
  }

  if (opts.watermark && img) drawWatermarkOverlay(targetCtx, w, contentH, opts.watermark);

  if (!forExport && cropSel && Math.abs(cropSel.w) > 4 && Math.abs(cropSel.h) > 4) {
    const rx = Math.min(cropSel.x, cropSel.x + cropSel.w);
    const ry = Math.min(cropSel.y, cropSel.y + cropSel.h);
    const rw = Math.abs(cropSel.w), rh = Math.abs(cropSel.h);
    targetCtx.save();
    // Dim outside area
    targetCtx.fillStyle = 'rgba(0, 0, 0, 0.52)';
    targetCtx.fillRect(0, 0, w, ry);
    targetCtx.fillRect(0, ry + rh, w, Math.max(0, contentH - (ry + rh)));
    targetCtx.fillRect(0, ry, rx, rh);
    targetCtx.fillRect(rx + rw, ry, Math.max(0, w - (rx + rw)), rh);

    // Subtle rule-of-thirds guides
    targetCtx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
    targetCtx.lineWidth = 1.5;
    for (let i = 1; i <= 2; i++) {
      targetCtx.beginPath();
      targetCtx.moveTo(rx + (rw * i) / 3, ry);
      targetCtx.lineTo(rx + (rw * i) / 3, ry + rh);
      targetCtx.moveTo(rx, ry + (rh * i) / 3);
      targetCtx.lineTo(rx + rw, ry + (rh * i) / 3);
      targetCtx.stroke();
    }

    // Main crop border
    targetCtx.strokeStyle = '#C94B52';
    targetCtx.lineWidth = 3;
    targetCtx.strokeRect(rx, ry, rw, rh);

    // 8 draggable handles (4 corners + 4 edges)
    const hs = 14;
    const handles = [
      [rx, ry], [rx + rw / 2, ry], [rx + rw, ry],
      [rx + rw, ry + rh / 2], [rx + rw, ry + rh],
      [rx + rw / 2, ry + rh], [rx, ry + rh], [rx, ry + rh / 2]
    ];
    for (const [hx, hy] of handles) {
      targetCtx.fillStyle = '#FFFFFF';
      targetCtx.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
      targetCtx.strokeStyle = '#C94B52';
      targetCtx.lineWidth = 2.5;
      targetCtx.strokeRect(hx - hs / 2, hy - hs / 2, hs, hs);
    }

    // Live dimensions pill
    const label = `${Math.round(rw)} × ${Math.round(rh)} px`;
    targetCtx.font = '700 15px IBM Plex Mono, Consolas, monospace';
    const tw = targetCtx.measureText(label).width + 18;
    const ly = ry > 34 ? ry - 32 : ry + 10;
    targetCtx.fillStyle = '#292F36';
    targetCtx.fillRect(rx + 4, ly, tw, 26);
    targetCtx.fillStyle = '#FFFFFF';
    targetCtx.textAlign = 'left';
    targetCtx.fillText(label, rx + 13, ly + 18);
    targetCtx.restore();
  }

  return { w, h, drawRect };
}

function getPostBrandingOptions() {
  return {
    enabled: $('ss-post-branding').checked,
    note: $('ss-post-note').value,
    logoEnabled: $('ss-post-logo-enabled').checked,
    logoPosition: $('ss-post-logo-position').value,
    boxHeight: Number($('ss-post-box-height').value),
    textSize: Number($('ss-post-text-size').value),
    textColor: $('ss-post-text-color').value,
    textAlign: $('ss-post-text-align').value,
    textBold: $('ss-post-text-bold').checked
  };
}

function syncOutputFormatButtons() {
  const preset = $('ss-preset').value;
  $('ss-story-options').hidden = !['ig-stories', 'ig-reels', 'tiktok', 'fb-stories'].includes(preset);
  const showSquareSafe = preset === 'ig-portrait' && $('ss-fit-mode').value === 'contain';
  $('ss-ig-square-safe-label').hidden = !showSquareSafe;
  $('ss-ig-square-safe-hint').hidden = !showSquareSafe;
  document.querySelectorAll('[data-output-preset]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.outputPreset === preset));
  });
}
function getStoryLayoutOptions() {
  return { position: $('brand-story-position').value, logoEnabled: $('ss-story-logo-enabled').checked,
    logoPosition: $('ss-story-logo-position').value };
}
function syncStoryLogoStatus() {
  const branding = activeWorkspace?.branding;
  $('ss-story-logo-status').textContent = branding?.storyLogoDataUrl ? 'Story logo uploaded. Save the brand preset to keep it in this workspace.'
    : branding?.logoDataUrl ? 'Using the logo from Branding.' : 'Upload a Story logo or add one in Branding.';
}
document.querySelectorAll('[data-output-preset]').forEach(button => {
  button.addEventListener('click', () => {
    $('ss-preset').value = button.dataset.outputPreset;
    $('ss-preset').dispatchEvent(new Event('change', { bubbles: true }));
  });
});

async function renderCanvas(forExport = false) {
  syncOutputFormatButtons();
  const b = activeWorkspace?.branding || DecupatDB.defaultWorkspace().branding;
  const social = currentSourceMeta.type === 'social-post';
  const itemsToDraw = (drawing && drawing.type !== 'crop') ? [...annotations, drawing] : annotations;
  const res = await drawBrandedComposition(canvas, ctx, {
    img: currentImage,
    presetKey: $('ss-preset').value,
    mode: 'native',
    fitMode: $('ss-fit-mode')?.value || 'contain',
    b,
    forExport,
    anns: itemsToDraw,
    cropSel: cropSelection,
    sampleBg: currentSourceMeta.sampledBg || null,
    customBackground: captureBackground, customBackgroundImage: captureBackgroundImage,
    instagramSquareSafe: $('ss-ig-square-safe').checked,
    isSocialPost: social,
    transform: imgTransform,
    story: { position: $('ss-story-position').value, logoEnabled: false }
  });
  lastImageDrawRect = res.drawRect;
  $('capture-dims-badge').textContent = `${res.w} × ${res.h}`;
  updateMoveGuards();
}

async function syncSocialExportImage() {
  if (currentSourceMeta.type !== 'social-post' || !socialRawImage || !socialCardImage) return;
  const nextImage = socialRawImage;
  if (currentImage !== nextImage) {
    currentImage = nextImage;
    originalImage = nextImage;
    cropSelection = null;
    cropDrag = null;
    annotations = [];
    redoStack = [];
    resetImgTransform();
    updateCropUI();
  }
}

async function renderBrandingPreview() {
  const bCanvas = $('branding-preview-canvas');
  if (!bCanvas || !activeWorkspace) return;
  const presetKey = ({ story: 'ig-stories', portrait: 'ig-portrait', square: 'ig-square', landscape: 'landscape-hd', original: 'original' })[brandingPreviewFormat] || 'ig-portrait';
  await drawBrandedComposition(bCanvas, bCanvas.getContext('2d'), {
    img: brandingSourceImage,
    presetKey,
    mode: 'branded',
    fitMode: 'contain',
    b: brandingPreviewFormat === 'original' ? { ...activeWorkspace.branding, footerHeights: { ...activeWorkspace.branding.footerHeights, auto: activeWorkspace.branding.footerHeights.original } } : activeWorkspace.branding,
    isSocialPost: $('ss-post-branding').checked,
    postBranding: getPostBrandingOptions(),
    story: getStoryLayoutOptions(),
    forExport: true
  });
}

async function loadBrandingSource(file, label = 'Image') {
  if (!file || !/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) throw Error('Choose a PNG, JPG, WebP or SVG image.');
  const data = await readSanitizedImageFile(file);
  brandingSourceImage = await loadImg(data);
  $('branding-source-status').textContent = `${label} · ${brandingSourceImage.naturalWidth} × ${brandingSourceImage.naturalHeight}`;
  await renderBrandingPreview();
}
$('branding-source-input').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try { await loadBrandingSource(file, file.name); }
  catch (error) { showToast(error.message || 'Could not load the image.'); }
  finally { event.target.value = ''; }
});
$('branding-use-capture').onclick = () => {
  if (!currentImage) return showToast('Capture or load an image in Capture Studio first.');
  brandingSourceImage = currentImage;
  $('branding-source-status').textContent = 'Using the current capture.';
  renderBrandingPreview();
};
async function copyCaptureToStudio() {
  if (!currentImage) throw Error('Capture or load an image first.');
  await renderCanvas(true);
  const image = await loadImg(canvas.toDataURL('image/png'));
  if (cropSelection) await renderCanvas(false);
  return image;
}
$('ss-send-branding').onclick = async () => {
  try {
    brandingSourceImage = await copyCaptureToStudio();
    $('branding-source-status').textContent = 'Capture sent from Capture Studio.';
    activateModule('branding');
  } catch (error) { showToast(error.message || 'Could not send the capture.'); }
};
$('ss-send-watermark').onclick = async () => {
  try {
    watermarkSource = await copyCaptureToStudio();
    activateModule('watermark');
  } catch (error) { showToast(error.message || 'Could not send the capture.'); }
};
$('wm-send-branding').onclick = async () => {
  try {
    if (!watermarkSource) throw Error('Upload an image or use a capture first.');
    renderWatermarkPreview();
    brandingSourceImage = await loadImg($('wm-canvas').toDataURL('image/png'));
    $('branding-source-status').textContent = 'Image sent from Watermark Studio.';
    activateModule('branding');
  } catch (error) { showToast(error.message || 'Could not send the image to Branding Studio.'); }
};

// --- Canvas Drawing, 8-Handle Interactive Crop & Manual Adjustment ---
function normalizeCrop(sel) {
  if (!sel) return null;
  const x = Math.min(sel.x, sel.x + sel.w);
  const y = Math.min(sel.y, sel.y + sel.h);
  return { x, y, w: Math.abs(sel.w), h: Math.abs(sel.h) };
}

function initFullImageCropBox() {
  if (!currentImage || !lastImageDrawRect) return;
  const { dx, dy, dw, dh, contentH } = lastImageDrawRect;
  const x1 = Math.max(0, Math.round(dx));
  const y1 = Math.max(0, Math.round(dy));
  const x2 = Math.min(canvas.width, Math.round(dx + dw));
  const y2 = Math.min(contentH, Math.round(dy + dh));
  if (x2 - x1 > 20 && y2 - y1 > 20) {
    cropSelection = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
}

function hitTestCropHandle(p, sel) {
  const r = normalizeCrop(sel);
  if (!r || r.w < 10 || r.h < 10) return null;
  const tol = 22;
  const pts = [
    ['nw', r.x, r.y], ['n', r.x + r.w / 2, r.y], ['ne', r.x + r.w, r.y],
    ['e', r.x + r.w, r.y + r.h / 2], ['se', r.x + r.w, r.y + r.h],
    ['s', r.x + r.w / 2, r.y + r.h], ['sw', r.x, r.y + r.h], ['w', r.x, r.y + r.h / 2]
  ];
  for (const [name, hx, hy] of pts) {
    if (Math.abs(p.x - hx) <= tol && Math.abs(p.y - hy) <= tol) return name;
  }
  if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) return 'move';
  return null;
}

function cursorForHandle(h) {
  if (h === 'nw' || h === 'se') return 'nwse-resize';
  if (h === 'ne' || h === 'sw') return 'nesw-resize';
  if (h === 'n' || h === 's') return 'ns-resize';
  if (h === 'e' || h === 'w') return 'ew-resize';
  if (h === 'move') return 'move';
  return 'crosshair';
}

function moveGuardValues(contentH = lastImageDrawRect?.contentH || canvas.height) {
  const max = Math.max(0, contentH * .4);
  const read = id => Math.min(max, Math.max(0, Number($(id).value) || 0));
  return { top: read('ss-guard-top'), bottom: read('ss-guard-bottom') };
}
function updateMoveGuards() {
  const show = $('ss-tool').value === 'none' && !!currentImage && !!lastImageDrawRect;
  const topLine = $('capture-guard-top'), bottomLine = $('capture-guard-bottom');
  topLine.hidden = bottomLine.hidden = !show;
  if (!show) return;
  const { top, bottom } = moveGuardValues(lastImageDrawRect.contentH);
  for (const line of [topLine, bottomLine]) {
    line.style.left = canvas.offsetLeft + 'px';
    line.style.width = canvas.offsetWidth + 'px';
  }
  topLine.style.top = canvas.offsetTop + top / canvas.height * canvas.offsetHeight + 'px';
  bottomLine.style.top = canvas.offsetTop + (lastImageDrawRect.contentH - bottom) / canvas.height * canvas.offsetHeight + 'px';
}
function updateCropUI() {
  const isCrop = $('ss-tool').value === 'crop';
  const hasApplied = !!(originalImage && currentImage && originalImage !== currentImage);
  const hasSel = !!(cropSelection && Math.abs(cropSelection.w) > 8 && Math.abs(cropSelection.h) > 8);
  $('ss-crop-actions').hidden = !(isCrop || hasApplied || hasSel);
  $('ss-background-controls').hidden = $('ss-tool').value !== 'background';
  $('ss-move-guards').hidden = $('ss-tool').value !== 'none';
  $('ss-tool-color').hidden = ['none', 'crop', 'background'].includes($('ss-tool').value);
  $('ss-crop-apply').disabled = !hasSel;
  $('ss-crop-reset').disabled = !hasApplied;

  document.querySelectorAll('[data-rail-tool]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.railTool === $('ss-tool').value)));
  // Sync Quick Stage Bar buttons
  if ($('qbar-crop')) $('qbar-crop').setAttribute('aria-pressed', String(isCrop));
  if ($('qbar-adjust')) $('qbar-adjust').setAttribute('aria-pressed', String($('ss-tool').value === 'none'));
  if ($('qbar-apply-crop')) $('qbar-apply-crop').hidden = !(isCrop && hasSel);
  if ($('qbar-cancel-crop')) $('qbar-cancel-crop').hidden = !isCrop;
  if ($('qbar-reset-orig')) $('qbar-reset-orig').hidden = !hasApplied;

  canvas.style.cursor = $('ss-tool').value === 'none' ? 'grab' : 'crosshair';
  updateMoveGuards();
}

function enterCropMode() {
  if (!currentImage) return showToast('Capture or paste a screenshot first.');
  $('ss-tool').value = 'crop';
  if (!cropSelection) initFullImageCropBox();
  updateCropUI();
  renderCanvas();
}

function exitCropMode() {
  cropSelection = null;
  cropDrag = null;
  if ($('ss-tool').value === 'crop') $('ss-tool').value = 'none';
  updateCropUI();
  renderCanvas();
}

$('ss-tool').addEventListener('change', () => {
  if ($('ss-tool').value === 'crop') {
    if (currentImage && !cropSelection) initFullImageCropBox();
  } else {
    cropSelection = null;
    cropDrag = null;
  }
  updateCropUI();
  renderCanvas();
});

function applyCaptureBackgroundColor() { captureBackgroundImage = null; captureBackground = $('ss-bg-color').value; renderCanvas(); }
$('ss-bg-color').addEventListener('input', applyCaptureBackgroundColor);
$('ss-bg-apply').addEventListener('click', applyCaptureBackgroundColor);
$('ss-bg-image').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try { captureBackgroundImage = await loadImg(await readSanitizedImageFile(file)); captureBackground = null; await renderCanvas(); }
  catch (error) { showToast(error.message || 'Could not load background image.'); }
  finally { event.target.value = ''; }
});
$('ss-bg-clear').addEventListener('click', () => { captureBackground = null; captureBackgroundImage = null; renderCanvas(); });
for (const id of ['ss-guard-top', 'ss-guard-bottom']) $(id).addEventListener('input', updateMoveGuards);
window.addEventListener('resize', updateMoveGuards);

document.querySelectorAll('[data-rail-tool]').forEach(button => button.addEventListener('click', () => {
  $('ss-tool').value = button.dataset.railTool;
  $('ss-tool').dispatchEvent(new Event('change', { bubbles: true }));
}));
document.querySelectorAll('[data-rail-action]').forEach(button => button.addEventListener('click', () => $(button.dataset.railAction).click()));

// Quick Stage Bar actions
if ($('qbar-crop')) $('qbar-crop').onclick = () => {
  if ($('ss-tool').value === 'crop') exitCropMode();
  else enterCropMode();
};
if ($('qbar-adjust')) $('qbar-adjust').onclick = () => {
  cropSelection = null; cropDrag = null;
  $('ss-tool').value = 'none';
  updateCropUI();
  renderCanvas();
};
if ($('qbar-fill')) $('qbar-fill').onclick = () => {
  $('ss-fit-mode').value = 'cover';
  resetImgTransform();
  renderCanvas();
  showToast('Filled entire surface (Cover).');
};
if ($('qbar-fit-all')) $('qbar-fit-all').onclick = () => {
  $('ss-fit-mode').value = 'contain';
  resetImgTransform();
  renderCanvas();
  showToast('Fitted full screenshot (Contain).');
};
if ($('qbar-fit-width')) $('qbar-fit-width').onclick = async () => {
  if (!currentImage) return;
  $('ss-fit-mode').value = 'contain';
  resetImgTransform();
  await renderCanvas();
  if (lastImageDrawRect && lastImageDrawRect.dw > 0) {
    const targetZoom = canvas.width / lastImageDrawRect.dw;
    imgTransform.zoom = Math.min(2.5, Math.max(0.5, +targetZoom.toFixed(2)));
    imgTransform.x = 0;
    // Align top of screenshot cleanly to top of canvas
    const newDh = lastImageDrawRect.dh * imgTransform.zoom;
    const contentH = lastImageDrawRect.contentH;
    imgTransform.y = newDh > contentH ? Math.round((newDh - contentH) / 2) : 0;
    syncTransformUI();
    renderCanvas();
    showToast('Adapted screenshot to canvas width.');
  }
};
if ($('qbar-center')) $('qbar-center').onclick = () => {
  imgTransform.x = 0;
  imgTransform.y = 0;
  syncTransformUI();
  renderCanvas();
};
if ($('qbar-apply-crop')) $('qbar-apply-crop').onclick = () => $('ss-crop-apply').click();
if ($('qbar-cancel-crop')) $('qbar-cancel-crop').onclick = exitCropMode;
if ($('qbar-reset-orig')) $('qbar-reset-orig').onclick = () => $('ss-crop-reset').click();

function canvasCoords(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) };
}
function syncTransformUI() {
  if ($('ss-zoom')) $('ss-zoom').value = Math.round(imgTransform.zoom * 100);
  if ($('ss-zoom-val')) $('ss-zoom-val').textContent = `${Math.round(imgTransform.zoom * 100)}%`;
  if ($('ss-pan-x')) $('ss-pan-x').value = Math.round(imgTransform.x);
  if ($('ss-pan-y')) $('ss-pan-y').value = Math.round(imgTransform.y);
}
function resetImgTransform() {
  imgTransform = { zoom: 1, x: 0, y: 0 };
  syncTransformUI();
}
if ($('ss-zoom')) $('ss-zoom').oninput = () => {
  imgTransform.zoom = Number($('ss-zoom').value) / 100;
  $('ss-zoom-val').textContent = `${$('ss-zoom').value}%`;
  renderCanvas();
};
if ($('ss-pan-x')) $('ss-pan-x').oninput = () => { imgTransform.x = Number($('ss-pan-x').value); renderCanvas(); };
if ($('ss-pan-y')) $('ss-pan-y').oninput = () => { imgTransform.y = Number($('ss-pan-y').value); renderCanvas(); };
if ($('ss-reset-pos')) $('ss-reset-pos').onclick = () => { resetImgTransform(); renderCanvas(); };

function snapCaptureAxis(value, center, threshold) {
  const snapped = Math.abs(value - center) <= threshold;
  return { value: snapped ? center : value, snapped };
}
function updateCaptureGuides(showX, showY) {
  const x = $('capture-guide-x'), y = $('capture-guide-y');
  x.hidden = !showX; y.hidden = !showY;
  if (showX) {
    x.style.left = (canvas.offsetLeft + canvas.offsetWidth / 2) + 'px';
    x.style.top = canvas.offsetTop + 'px'; x.style.height = canvas.offsetHeight + 'px';
  }
  if (showY) {
    y.style.top = (canvas.offsetTop + canvas.offsetHeight / 2) + 'px';
    y.style.left = canvas.offsetLeft + 'px'; y.style.width = canvas.offsetWidth + 'px';
  }
}

canvas.addEventListener('mousedown', e => {
  const tool = $('ss-tool').value;
  const p = canvasCoords(e);
  if (tool === 'none') {
    if (!currentImage) return;
    if (!lastImageDrawRect) return;
    const rect = lastImageDrawRect;
    panning = { startX: p.x, startY: p.y, origX: imgTransform.x, origY: imgTransform.y,
      centerX: imgTransform.x + canvas.width / 2 - (rect.dx + rect.dw / 2),
      centerY: imgTransform.y + canvas.height / 2 - (rect.dy + rect.dh / 2) };
    canvas.style.cursor = 'grabbing';
    return;
  }
  if (tool === 'crop') {
    if (!currentImage || !lastImageDrawRect) return;
    const hit = hitTestCropHandle(p, cropSelection);
    if (hit) {
      cropDrag = { mode: hit, startX: p.x, startY: p.y, orig: normalizeCrop(cropSelection) };
      return;
    }
    // Start drawing a fresh crop box
    const cx = Math.max(0, Math.min(canvas.width, p.x));
    const cy = Math.max(0, Math.min(lastImageDrawRect.contentH, p.y));
    cropSelection = { x: cx, y: cy, w: 0, h: 0 };
    drawing = { type: 'crop', x: cx, y: cy, w: 0, h: 0 };
    updateCropUI();
    return;
  }
  if (tool === 'background') return;
  if (tool === 'text') {
    const text = prompt('Text note:');
    if (text) { annotations.push({ type: 'text', x: p.x, y: p.y, text, color: $('ss-tool-color').value }); redoStack = []; renderCanvas(); }
    return;
  }
  if (tool === 'background') return;
  drawing = { type: tool, x: p.x, y: p.y, w: 0, h: 0, color: $('ss-tool-color').value };
});

function moveCaptureImage(e) {
  if (!panning) return;
  const p = canvasCoords(e);
  const bounds = canvas.getBoundingClientRect();
  const rawX = panning.origX + (p.x - panning.startX);
  const rawY = panning.origY + (p.y - panning.startY);
  const x = snapCaptureAxis(rawX, panning.centerX, 8 * canvas.width / Math.max(1, bounds.width));
  const y = snapCaptureAxis(rawY, panning.centerY, 8 * canvas.height / Math.max(1, bounds.height));
  imgTransform.x = x.value; imgTransform.y = y.value;
  updateCaptureGuides(x.snapped, y.snapped);
  syncTransformUI();
  renderCanvas();
}
window.addEventListener('mousemove', e => { if (panning) moveCaptureImage(e); });

canvas.addEventListener('mousemove', e => {
  const p = canvasCoords(e);
  if (panning) return;
  if (cropDrag && lastImageDrawRect) {
    const maxW = canvas.width, maxH = lastImageDrawRect.contentH;
    const o = cropDrag.orig;
    const dx = p.x - cropDrag.startX, dy = p.y - cropDrag.startY;
    let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
    const m = cropDrag.mode;
    if (m === 'move') {
      const nx = Math.max(0, Math.min(maxW - o.w, o.x + dx));
      const ny = Math.max(0, Math.min(maxH - o.h, o.y + dy));
      x1 = nx; y1 = ny; x2 = nx + o.w; y2 = ny + o.h;
    } else {
      if (m.includes('w')) x1 = Math.max(0, Math.min(x2 - 20, o.x + dx));
      if (m.includes('e')) x2 = Math.min(maxW, Math.max(x1 + 20, o.x + o.w + dx));
      if (m.includes('n')) y1 = Math.max(0, Math.min(y2 - 20, o.y + dy));
      if (m.includes('s')) y2 = Math.min(maxH, Math.max(y1 + 20, o.y + o.h + dy));
    }
    cropSelection = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    renderCanvas();
    return;
  }
  if (!drawing) {
    if ($('ss-tool').value === 'crop' && cropSelection) {
      canvas.style.cursor = cursorForHandle(hitTestCropHandle(p, cropSelection));
    }
    return;
  }
  if (drawing.type === 'crop' && lastImageDrawRect) {
    const cx = Math.max(0, Math.min(canvas.width, p.x));
    const cy = Math.max(0, Math.min(lastImageDrawRect.contentH, p.y));
    drawing.w = cx - drawing.x; drawing.h = cy - drawing.y;
    cropSelection = { x: drawing.x, y: drawing.y, w: drawing.w, h: drawing.h };
    renderCanvas();
    return;
  }
  drawing.w = p.x - drawing.x; drawing.h = p.y - drawing.y;
  renderCanvas();
});

window.addEventListener('mouseup', () => {
  if (panning) {
    panning = null;
    updateCaptureGuides(false, false);
    canvas.style.cursor = $('ss-tool').value === 'none' ? 'grab' : 'crosshair';
    return;
  }
  if (cropDrag) {
    cropDrag = null;
    updateCropUI();
    renderCanvas();
    return;
  }
  if (!drawing) return;
  if (drawing.type === 'crop') {
    if (Math.abs(drawing.w) <= 8 || Math.abs(drawing.h) <= 8) cropSelection = null;
    else cropSelection = normalizeCrop(cropSelection);
    drawing = null; updateCropUI(); renderCanvas(); return;
  }
  if (Math.abs(drawing.w) > 5 || Math.abs(drawing.h) > 5) { annotations.push(drawing); redoStack = []; }
  drawing = null; renderCanvas();
});

window.addEventListener('keydown', e => {
  if ($('ss-tool').value !== 'crop') return;
  if (e.key === 'Enter' && cropSelection) { e.preventDefault(); $('ss-crop-apply').click(); }
  if (e.key === 'Escape') { e.preventDefault(); exitCropMode(); }
});

$('ss-crop-apply').onclick = async () => {
  if (!cropSelection || !currentImage || !lastImageDrawRect) return;
  const r = normalizeCrop(cropSelection);
  const { dx, dy, dw, dh } = lastImageDrawRect;
  const ix1 = Math.max(0, Math.min(currentImage.naturalWidth, Math.round(((r.x - dx) / dw) * currentImage.naturalWidth)));
  const iy1 = Math.max(0, Math.min(currentImage.naturalHeight, Math.round(((r.y - dy) / dh) * currentImage.naturalHeight)));
  const ix2 = Math.max(0, Math.min(currentImage.naturalWidth, Math.round((((r.x + r.w) - dx) / dw) * currentImage.naturalWidth)));
  const iy2 = Math.max(0, Math.min(currentImage.naturalHeight, Math.round((((r.y + r.h) - dy) / dh) * currentImage.naturalHeight)));
  const cw = ix2 - ix1, ch = iy2 - iy1;
  if (cw < 10 || ch < 10) return showToast('Selected area is too small.');
  const out = document.createElement('canvas');
  out.width = cw; out.height = ch;
  out.getContext('2d').drawImage(currentImage, ix1, iy1, cw, ch, 0, 0, cw, ch);
  currentImage = await loadImg(out.toDataURL('image/png'));
  cropSelection = null; cropDrag = null; annotations = []; redoStack = [];
  resetImgTransform();
  $('ss-tool').value = 'none';
  updateCropUI();
  renderCanvas();
  showToast(`Cropped to ${cw} × ${ch} px — drag or zoom to adjust.`);
};
$('ss-crop-cancel').onclick = exitCropMode;
$('ss-crop-reset').onclick = () => {
  if (!originalImage) return;
  currentImage = originalImage;
  cropSelection = null; cropDrag = null; annotations = []; redoStack = [];
  resetImgTransform();
  updateCropUI();
  renderCanvas();
  showToast('Restored original capture.');
};

$('ss-undo').onclick = () => { if (annotations.length) { redoStack.push(annotations.pop()); renderCanvas(); } };
$('ss-redo').onclick = () => { if (redoStack.length) { annotations.push(redoStack.pop()); renderCanvas(); } };
$('ss-preset').onchange = () => {
  $('ss-custom-size').hidden = $('ss-preset').value !== 'custom';
  if ($('ss-fit-mode').value === 'contain') resetImgTransform();
  renderCanvas();
};
$('ss-story-position').addEventListener('change', renderCanvas);
$('brand-story-position').addEventListener('change', renderBrandingPreview);
for (const id of ['ss-story-logo-enabled', 'ss-story-logo-position']) $(id).addEventListener('change', renderBrandingPreview);
$('ss-story-logo-input').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    if (!/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) throw Error('Choose a PNG, JPG, WebP or SVG logo.');
    const workspace = activeWorkspace;
    const data = await readSanitizedImageFile(file);
    await loadImg(data);
    if (workspace !== activeWorkspace) throw Error('Workspace changed while loading the logo. Please try again.');
    workspace.branding.storyLogoDataUrl = data;
    $('ss-story-logo-enabled').checked = true;
    syncStoryLogoStatus(); await renderBrandingPreview();
  } catch (error) { showToast(error.message || 'Could not load this logo.'); }
  finally { event.target.value = ''; }
});
$('ss-story-logo-clear').onclick = () => { activeWorkspace.branding.storyLogoDataUrl = ''; syncStoryLogoStatus(); renderBrandingPreview(); };
$('ss-post-branding').onchange = () => {
  $('ss-post-branding-fields').hidden = !$('ss-post-branding').checked;
  renderBrandingPreview();
};
for (const id of ['ss-post-note', 'ss-post-logo-enabled', 'ss-post-logo-position', 'ss-post-box-height', 'ss-post-text-size', 'ss-post-text-color', 'ss-post-text-align', 'ss-post-text-bold']) $(id).addEventListener('input', () => renderBrandingPreview());
$('ss-ig-square-safe').onchange = () => { resetImgTransform(); renderCanvas(); };
$('ss-fit-mode').onchange = () => {
  resetImgTransform();
  renderCanvas();
};
let customAspectRatio = 1;
function customDimensionRatio() {
  const width = Number($('ss-custom-w').value), height = Number($('ss-custom-h').value);
  return width > 0 && height > 0 ? width / height : 1;
}
$('ss-custom-lock').onchange = () => { customAspectRatio = customDimensionRatio(); };
$('ss-custom-w').oninput = () => {
  const width = Number($('ss-custom-w').value);
  if ($('ss-custom-lock').checked && width >= 200) {
    const height = Math.max(200, Math.round(width / customAspectRatio));
    $('ss-custom-h').value = height;
    if (height === 200 && width / customAspectRatio < 200) $('ss-custom-w').value = Math.round(200 * customAspectRatio);
  }
  else if (!$('ss-custom-lock').checked) customAspectRatio = customDimensionRatio();
  renderCanvas();
};
$('ss-custom-h').oninput = () => {
  const height = Number($('ss-custom-h').value);
  if ($('ss-custom-lock').checked && height >= 200) {
    const width = Math.max(200, Math.round(height * customAspectRatio));
    $('ss-custom-w').value = width;
    if (width === 200 && height * customAspectRatio < 200) $('ss-custom-h').value = Math.round(200 / customAspectRatio);
  }
  else if (!$('ss-custom-lock').checked) customAspectRatio = customDimensionRatio();
  renderCanvas();
};
$('ss-custom-swap').onclick = () => {
  const width = $('ss-custom-w').value;
  $('ss-custom-w').value = $('ss-custom-h').value; $('ss-custom-h').value = width;
  customAspectRatio = customDimensionRatio(); renderCanvas();
};
$('ss-custom-reset').onclick = () => {
  $('ss-custom-w').value = '1080'; $('ss-custom-h').value = '1350';
  customAspectRatio = 1080 / 1350; renderCanvas();
};
$('ss-safe-area').onchange = () => { $('safe-area-overlay').hidden = !$('ss-safe-area').checked; };

async function exportCanvas(mime, ext) {
  const client = safeSegment(activeWorkspace?.branding?.clientName, 'DECUPAT');
  const filename = `${client}_${$('ss-preset').value}_${new Date().toISOString().slice(0, 10)}.${ext}`;
  await renderCanvas(true);
  const blob = await canvasToBlob(canvas, mime);
  if (cropSelection) renderCanvas(false);
  const wsFolder = activeWorkspace?.name || 'My Workspace';
  if (await writeToSaveFolder([wsFolder, 'screenshots'], filename, blob, true)) {
    showToast(`Saved to ${wsFolder}/screenshots/${filename}`);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename; a.click();
  showToast(`Exported ${filename}`);
}
$('ss-export-png').onclick = () => exportCanvas('image/png', 'png').catch(error => showToast(error.message || 'Export failed.'));
$('ss-export-jpg').onclick = () => exportCanvas('image/jpeg', 'jpg').catch(error => showToast(error.message || 'Export failed.'));
$('ss-export-webp').onclick = () => exportCanvas('image/webp', 'webp').catch(error => showToast(error.message || 'Export failed.'));
$('ss-export-batch').onclick = async () => {
  if (!currentImage) return showToast('Capture or load an image first.');
  if (typeof JSZip === 'undefined') return showToast('ZIP exporter is unavailable.');
  const types = [...document.querySelectorAll('.batch-type:checked')].map(input => input.value);
  const presets = [...document.querySelectorAll('.batch-preset:checked')].map(input => input.value);
  if (!types.length || !presets.length) return showToast('Choose at least one file type and size.');
  const button = $('ss-export-batch');
  const progress = $('ss-export-progress');
  const status = $('ss-export-status');
  button.disabled = true;
  progress.hidden = false;
  progress.value = 0;
  const total = types.length * presets.length;
  let completed = 0;
  try {
    const zip = new JSZip();
    const b = activeWorkspace?.branding || DecupatDB.defaultWorkspace().branding;
    const social = currentSourceMeta.type === 'social-post';
    const mode = 'native';
    const itemsToDraw = (drawing && drawing.type !== 'crop') ? [...annotations, drawing] : annotations;
    const tempCanvas = document.createElement('canvas');
    const tempCtx = tempCanvas.getContext('2d');
    for (const preset of presets) {
      status.textContent = `Rendering ${preset}…`;
      await drawBrandedComposition(tempCanvas, tempCtx, {
        img: currentImage, presetKey: preset, mode, fitMode: $('ss-fit-mode').value, b,
        forExport: true, anns: itemsToDraw, sampleBg: currentSourceMeta.sampledBg || null, customBackground: captureBackground, customBackgroundImage: captureBackgroundImage, instagramSquareSafe: $('ss-ig-square-safe').checked,
        isSocialPost: social, transform: imgTransform, story: { position: $('ss-story-position').value, logoEnabled: false }
      });
      for (const type of types) {
        status.textContent = `Encoding ${preset.toUpperCase()} as ${type.toUpperCase()} · ${completed + 1}/${total}`;
        const filename = `${preset}/DECUPAT-${preset}.${type}`;
        const blob = type === 'pdf'
          ? await decupatImagePdf(tempCanvas)
          : await canvasToBlob(tempCanvas, type === 'jpg' ? 'image/jpeg' : type === 'webp' ? 'image/webp' : 'image/png');
        zip.file(filename, blob);
        completed++;
        progress.value = Math.round(completed / total * 85);
      }
    }
    zip.file('manifest.json', JSON.stringify({
      product: 'DECUPAT', version: VERSION, exportedAt: new Date().toISOString(),
      source: currentSourceMeta.sourceUrl || '', presets, types, branded: mode === 'branded'
    }, null, 2));
    status.textContent = 'Packing ZIP…';
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 5 } }, metadata => {
      progress.value = 85 + Math.round(metadata.percent * 0.15);
    });
    const filename = `DECUPAT-multi-export-${new Date().toISOString().slice(0, 10)}.zip`;
    const wsFolder = activeWorkspace?.name || 'My Workspace';
    let savedToFolder = false;
    try { savedToFolder = await writeToSaveFolder([wsFolder, 'exports'], filename, blob, true); }
    catch (error) { console.warn('Local folder unavailable; using browser download.', error); }
    if (!savedToFolder) {
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);
      link.href = url; link.download = filename; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    progress.value = 100;
    status.textContent = `Exported ${completed} files across ${presets.length} sizes.`;
    showToast('Multi-export ZIP saved locally.');
  } catch (error) {
    console.error(error);
    status.textContent = `Multi-export failed: ${error.message || error}`;
    showToast('Multi-export failed.');
  } finally {
    button.disabled = false;
  }
};
$('ss-copy-clip').onclick = async () => {
  await renderCanvas(true);
  canvas.toBlob(async blob => {
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); showToast('Copied to clipboard.'); }
    catch { showToast('Clipboard copy failed.'); }
  });
};
$('ss-save-lib').onclick = async () => {
  await renderCanvas(true);
  await DecupatDB.putOne('items', {
    id: 'ss-' + crypto.randomUUID().slice(0, 8),
    workspaceId: activeWorkspace.id,
    type: 'screenshot',
    title: currentSourceMeta.sourceTitle || 'Branded Capture',
    platform: currentSourceMeta.platform || 'Capture Studio',
    sourceUrl: currentSourceMeta.sourceUrl || '',
    client: activeWorkspace.branding.clientName,
    hash: currentSourceMeta.hash || '',
    thumb: canvas.toDataURL('image/jpeg', 0.5),
    createdAt: new Date().toISOString()
  });
  showToast('Saved to Projects.');
};

// --- Branding Studio Controls (5-40% Logo Width, Independent Footer Height per Format, Custom Footer Image) ---
function hexLuminance(hex) {
  const n = (hex || '#FFFFFF').replace('#', '');
  const [r, g, b] = [0, 2, 4].map(i => {
    const v = parseInt(n.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function updateContrastBadge() {
  const bg = $('brand-footer-color').value;
  const lum = hexLuminance(bg);
  const ratioWhite = 1.05 / (lum + 0.05);
  const ratioDark = (lum + 0.05) / 0.05;
  const best = ratioDark >= ratioWhite ? 'Dark Logo (#25272B)' : 'White Logo (#FFFFFF)';
  const ratio = Math.max(ratioWhite, ratioDark).toFixed(2);
  $('contrast-badge').textContent = `Footer Contrast: ${best} · ${ratio}:1 (WCAG ${ratio >= 4.5 ? 'AA Pass' : 'Low'})`;
}

[...document.querySelectorAll('#brand-preview-format button')].forEach(b => {
  b.addEventListener('click', () => {
    brandingPreviewFormat = b.dataset.bformat;
    [...document.querySelectorAll('#brand-preview-format button')].forEach(x => x.setAttribute('aria-pressed', String(x === b)));
    $('brand-footer-fmt-label').textContent = brandingPreviewFormat[0].toUpperCase() + brandingPreviewFormat.slice(1);
    $('brand-footer-h').value = activeWorkspace.branding.footerHeights[brandingPreviewFormat] || (brandingPreviewFormat === 'portrait' ? 270 : 240);
    renderBrandingPreview();
  });
});

function syncBrandingUI() {
  if (!activeWorkspace) return;
  syncStoryLogoStatus();
  const b = activeWorkspace.branding;
  $('brand-client').value = b.clientName || 'DECUPAT';
  $('brand-logo-pos').value = b.logoPosition || 'bottom-center';
  $('brand-logo-pct').value = b.logoWidthPct ?? 40;
  $('brand-logo-pct-val').textContent = `${b.logoWidthPct ?? 40}%`;
  $('brand-logo-opacity').value = b.logoOpacity ?? 1;
  $('brand-bg-type').value = b.bgType || 'solid';
  $('brand-bg-1').value = b.bgColor || '#FFFFFF';
  $('brand-bg-2').value = b.bgColor2 || '#E5E2E0';
  $('brand-bg-fit').value = b.bgImageFit || 'cover';
  $('brand-bg-opacity').value = b.bgOpacity ?? 1;
  $('brand-bg-blur').value = b.bgBlur ?? 25;
  $('brand-padding').value = b.padding ?? 0;
  $('brand-header-on').checked = !!b.headerEnabled;
  $('brand-header-color').value = b.headerColor || '#292f36';
  $('brand-header-height').value = b.headerHeight ?? 200;
  $('brand-header-text').value = b.headerText || '';
  $('brand-header-text-color').value = b.headerTextColor || '#ffffff';
  $('brand-header-logo').checked = !!b.headerLogoEnabled;
  $('brand-header-img-fit').value = b.headerImageFit || 'contain';
  $('brand-footer-on').checked = b.footerEnabled !== false;
  $('brand-footer-color').value = b.footerColor || '#292F36';
  $('brand-footer-h').value = b.footerHeights?.[brandingPreviewFormat] || (brandingPreviewFormat === 'portrait' ? 270 : 240);
  $('brand-footer-img-fit').value = b.footerImageFit || 'cover';
  if (b.footerImageDataUrl) { $('brand-footer-img-preview').src = b.footerImageDataUrl; $('brand-footer-img-preview').hidden = false; }
  else { $('brand-footer-img-preview').hidden = true; }
  updateContrastBadge();
}

function applyLiveBrandingChange() {
  if (!activeWorkspace) return;
  const b = activeWorkspace.branding;
  b.clientName = $('brand-client').value;
  b.logoPosition = $('brand-logo-pos').value;
  b.logoWidthPct = Number($('brand-logo-pct').value);
  $('brand-logo-pct-val').textContent = `${b.logoWidthPct}%`;
  b.logoOpacity = Number($('brand-logo-opacity').value);
  b.bgType = $('brand-bg-type').value;
  b.bgColor = $('brand-bg-1').value;
  b.bgColor2 = $('brand-bg-2').value;
  b.bgImageFit = $('brand-bg-fit').value;
  b.bgOpacity = Number($('brand-bg-opacity').value);
  b.bgBlur = Number($('brand-bg-blur').value);
  b.padding = Number($('brand-padding').value);
  b.headerEnabled = $('brand-header-on').checked;
  b.headerColor = $('brand-header-color').value;
  b.headerHeight = Math.max(0, Math.min(720, Number($('brand-header-height').value) || 0));
  b.headerText = $('brand-header-text').value;
  b.headerTextColor = $('brand-header-text-color').value;
  b.headerLogoEnabled = $('brand-header-logo').checked;
  b.headerImageFit = $('brand-header-img-fit').value;
  b.footerEnabled = $('brand-footer-on').checked;
  b.footerColor = $('brand-footer-color').value;
  const fh = Math.max(80, Number($('brand-footer-h').value) || 360);
  b.footerHeights[brandingPreviewFormat] = fh;
  b.footerHeight = fh;
  b.footerImageFit = $('brand-footer-img-fit').value;
  updateContrastBadge();
  renderBrandingPreview();
  renderCanvas();
}

for (const id of ['brand-client', 'brand-logo-pos', 'brand-logo-pct', 'brand-logo-opacity', 'brand-bg-type', 'brand-bg-1', 'brand-bg-2', 'brand-bg-fit', 'brand-bg-opacity', 'brand-bg-blur', 'brand-padding', 'brand-header-on', 'brand-header-color', 'brand-header-height', 'brand-header-text', 'brand-header-text-color', 'brand-header-logo', 'brand-header-img-fit', 'brand-footer-on', 'brand-footer-color', 'brand-footer-h', 'brand-footer-img-fit']) {
  $(id).addEventListener('input', applyLiveBrandingChange);
  $(id).addEventListener('change', applyLiveBrandingChange);
}

async function readSanitizedImageFile(f) {
  if (f.type === 'image/svg+xml') {
    const raw = await f.text();
    const doc = new DOMParser().parseFromString(raw, 'image/svg+xml');
    doc.querySelectorAll('script, foreignObject, iframe, object, embed').forEach(el => el.remove());
    doc.querySelectorAll('*').forEach(el => [...el.attributes].forEach(a => {
      const name = a.name.toLowerCase();
      const value = a.value.trim();
      if (name.startsWith('on')) el.removeAttribute(a.name);
      if ((name === 'href' || name === 'xlink:href') && value && !value.startsWith('#') && !value.startsWith('data:image/')) {
        el.removeAttribute(a.name);
      }
    }));
    const clean = new XMLSerializer().serializeToString(doc.documentElement);
    return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(clean)));
  }
  const reader = new FileReader();
  return new Promise((resolve, reject) => {
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || Error('Could not read image.'));
    reader.readAsDataURL(f);
  });
}

$('brand-logo-input').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  activeWorkspace.branding.logoDataUrl = await readSanitizedImageFile(f);
  syncBrandingUI(); renderBrandingPreview(); renderCanvas();
});
$('brand-logo-clear').onclick = () => { activeWorkspace.branding.logoDataUrl = ''; syncBrandingUI(); renderBrandingPreview(); renderCanvas(); };

$('brand-bg-image').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw Error('Choose a PNG, JPG or WebP image.');
    const workspace = activeWorkspace;
    const data = await readSanitizedImageFile(file);
    await loadImg(data);
    if (workspace !== activeWorkspace) throw Error('Workspace changed while loading the image. Please try again.');
    workspace.branding.bgImageDataUrl = data;
    workspace.branding.bgType = 'image';
    syncBrandingUI(); renderBrandingPreview(); renderCanvas();
  } catch (error) { showToast(error.message || 'Background image could not be loaded.'); }
  finally { event.target.value = ''; }
});
$('brand-bg-clear').onclick = () => {
  activeWorkspace.branding.bgImageDataUrl = '';
  renderBrandingPreview(); renderCanvas();
};

$('brand-header-img-input').addEventListener('change', async event => {
  const file = event.target.files?.[0]; if (!file) return;
  try {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) throw Error('Choose a PNG, JPG or WebP image.');
    const workspace = activeWorkspace;
    const data = await readSanitizedImageFile(file); await loadImg(data);
    if (workspace !== activeWorkspace) throw Error('Workspace changed while loading the image.');
    workspace.branding.headerImageDataUrl = data;
    renderBrandingPreview(); renderCanvas();
  } catch (error) { showToast(error.message || 'Could not load header image.'); }
  finally { event.target.value = ''; }
});
$('brand-header-img-clear').onclick = () => { activeWorkspace.branding.headerImageDataUrl = ''; renderBrandingPreview(); renderCanvas(); };

$('brand-footer-img-input').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  activeWorkspace.branding.footerImageDataUrl = await readSanitizedImageFile(f);
  syncBrandingUI(); renderBrandingPreview(); renderCanvas();
});
$('brand-footer-img-clear').onclick = () => { activeWorkspace.branding.footerImageDataUrl = ''; syncBrandingUI(); renderBrandingPreview(); renderCanvas(); };

$('brand-save-ws').onclick = async () => {
  applyLiveBrandingChange();
  activeWorkspace.updatedAt = new Date().toISOString();
  await DecupatDB.putOne('workspaces', activeWorkspace);
  syncWorkspacesToFolder(false).catch(() => {});
  showToast('Brand preset saved to active workspace.');
};
$('brand-ig-portrait-fit').onclick = () => {
  brandingPreviewFormat = 'portrait';
  [...document.querySelectorAll('#brand-preview-format button')].forEach(button => button.setAttribute('aria-pressed', String(button.dataset.bformat === 'portrait')));
  activeWorkspace.branding.footerHeights.portrait = 270;
  $('brand-footer-fmt-label').textContent = 'Portrait';
  $('brand-footer-h').value = 270;
  renderBrandingPreview();
  showToast('Instagram portrait: 1080 × 1350 with a 270 px footer.');
};

async function exportBrandingPreview(mime, extension) {
  if (!brandingSourceImage) throw Error('Upload an image or use a capture first.');
  await renderBrandingPreview();
  const preview = $('branding-preview-canvas');
  const blob = await canvasToBlob(preview, mime);
  const name = `${safeSegment(activeWorkspace?.branding?.clientName, 'DECUPAT')}_${brandingPreviewFormat}_${preview.width}x${preview.height}.${extension}`;
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  showToast(`Exported ${name}`);
}
$('brand-export-png').onclick = () => exportBrandingPreview('image/png', 'png').catch(error => showToast(error.message));
$('brand-export-jpg').onclick = () => exportBrandingPreview('image/jpeg', 'jpg').catch(error => showToast(error.message));
$('brand-export-webp').onclick = () => exportBrandingPreview('image/webp', 'webp').catch(error => showToast(error.message));

// --- Article Clipper & Ad Creative ---
function renderArticle(art) {
  currentArticle = art;
  articleCarouselSlides = [];
  $('article-carousel-wrap').innerHTML = '';
  let skippedLeadImage = false;
  const blocks = (art.blocks?.length ? art.blocks : (art.paragraphs || []).map(paragraph => ({ type: 'text', ...paragraph })))
    .map(block => {
      if (block.type === 'image' && /^https?:/i.test(block.url || '')) {
        if (!skippedLeadImage && art.leadImage && block.url === art.leadImage) { skippedLeadImage = true; return ''; }
        const caption = block.caption ? `<figcaption class="muted" style="margin-top:6px">${escapeHTML(block.caption)}</figcaption>` : '';
        return `<figure style="margin:20px 0"><img src="${escapeHTML(block.url)}" alt="${escapeHTML(block.alt || '')}" loading="lazy" referrerpolicy="no-referrer" style="display:block;max-width:100%;height:auto;border-radius:10px">${caption}</figure>`;
      }
      if (block.type !== 'text' || !block.text) return '';
      if (block.tag === 'h2') return `<h2 style="margin:24px 0 10px">${escapeHTML(block.text)}</h2>`;
      if (block.tag === 'h3') return `<h3 style="margin:20px 0 8px">${escapeHTML(block.text)}</h3>`;
      if (block.tag === 'blockquote') return `<blockquote style="margin:18px 0;padding:8px 18px;border-left:4px solid var(--primary)">${escapeHTML(block.text)}</blockquote>`;
      if (block.tag === 'pre') return `<pre style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHTML(block.text)}</pre>`;
      if (block.tag === 'li') return `<p style="margin-left:18px">• ${escapeHTML(block.text)}</p>`;
      return `<p>${escapeHTML(block.text)}</p>`;
    }).join('');
  const leadImage = /^https?:/i.test(art.leadImage || '')
    ? `<img src="${escapeHTML(art.leadImage)}" alt="" referrerpolicy="no-referrer" style="display:block;width:100%;max-height:520px;object-fit:cover;border-radius:12px;margin:14px 0 20px">`
    : '';
  const stats = art.wordCount ? `${Number(art.wordCount).toLocaleString()} words · ${art.readingMinutes || 1} min read` : '';
  $('article-preview').innerHTML = `
    <div class="muted">${[art.publication, art.author || 'Staff', art.date, stats].filter(Boolean).map(escapeHTML).join(' · ')}</div>
    <h3 style="margin:6px 0">${escapeHTML(art.title)}</h3>
    <p class="muted">${escapeHTML(art.subtitle || '')}</p>
    ${leadImage}
    <div style="margin-top:12px;max-width:820px">${blocks || '<p class="muted">No readable article body was detected.</p>'}</div>
    <p style="margin-top:28px"><a href="${escapeHTML(art.sourceUrl || '#')}" target="_blank" rel="noreferrer">Open original article ↗</a></p>
  `;
}
[...document.querySelectorAll('#article-view-mode button')].forEach(button => {
  button.onclick = () => {
    const mode = button.dataset.amode;
    if (mode === 'original') {
      if (!currentArticle?.sourceUrl) return showToast('Load an article first.');
      chrome.tabs.create({ url: currentArticle.sourceUrl, active: true });
      return;
    }
    [...document.querySelectorAll('#article-view-mode button')].forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  };
});
$('art-copy-text').onclick = async () => {
  if (!currentArticle) return;
  const txt = [currentArticle.title, currentArticle.subtitle, ...(currentArticle.paragraphs || []).map(p => p.text)].join('\n\n');
  await navigator.clipboard.writeText(txt);
  showToast('Article text copied.');
};
function articleCarouselOptions() {
  return {
    format: $('art-slide-format').value,
    background: $('art-slide-bg').value,
    ink: $('art-slide-ink').value,
    accent: $('art-slide-accent').value,
    fontSize: Number($('art-slide-font').value),
    includeImages: $('art-slide-images').checked,
    showBrand: $('art-slide-brand').checked,
    watermark: $('art-slide-watermark').checked
  };
}

function useArticleThemeColors() {
  const palette = globalThis.DECUPAT_THEMES?.[document.documentElement.dataset.theme] || globalThis.DECUPAT_THEMES?.['elven-silver'];
  $('art-slide-bg').value = palette?.canvas || '#F1F5F8';
  $('art-slide-ink').value = palette?.ink || '#17232E';
  $('art-slide-accent').value = palette?.primary || '#9EB5C8';
  if (articleCarouselSlides.length) renderCarouselEditor();
}
$('art-slide-use-theme').onclick = useArticleThemeColors;
$('art-slide-font').oninput = () => { $('art-slide-font-value').textContent = `${$('art-slide-font').value} px`; };
$('art-slide-images').onchange = () => {
  if (articleCarouselSlides.length) showToast('Click Generate Carousel to apply this choice. Existing slide edits will be replaced.');
};
for (const id of ['art-slide-format', 'art-slide-bg', 'art-slide-ink', 'art-slide-accent', 'art-slide-font', 'art-slide-brand', 'art-slide-watermark']) {
  $(id).addEventListener('input', () => { if (articleCarouselSlides.length) renderCarouselEditor(); });
}

function splitArticleText(value, maxChars) {
  const pieces = String(value || '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/u);
  const result = [];
  let chunk = '';
  for (const sentence of pieces) {
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      if (chunk) { result.push(chunk); chunk = ''; }
      let line = '';
      for (const word of sentence.split(/\s+/)) {
        if (line && `${line} ${word}`.length > maxChars) { result.push(line); line = word; }
        else line = line ? `${line} ${word}` : word;
      }
      if (line) result.push(line);
    } else if (chunk && `${chunk} ${sentence}`.length > maxChars) {
      result.push(chunk);
      chunk = sentence;
    } else chunk = chunk ? `${chunk} ${sentence}` : sentence;
  }
  if (chunk) result.push(chunk);
  return result;
}

function splitArticleTextMeasured(value, ctx, maxWidth, maxLines) {
  const lines = [];
  for (const paragraph of String(value || '').replace(/\r/g, '').split('\n')) {
    if (!paragraph.trim()) { if (lines.length && lines.at(-1) !== '') lines.push(''); continue; }
    let line = '';
    for (const word of paragraph.trim().split(/\s+/).filter(Boolean)) {
      const candidate = line ? `${line} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) { line = candidate; continue; }
      if (line) { lines.push(line); line = ''; }
      for (const char of Array.from(word)) {
        if (line && ctx.measureText(line + char).width > maxWidth) { lines.push(line); line = ''; }
        line += char;
      }
    }
    if (line) lines.push(line);
  }
  while (lines.at(-1) === '') lines.pop();
  const pages = [];
  for (let i = 0; i < lines.length; i += Math.max(1, maxLines)) pages.push(lines.slice(i, i + Math.max(1, maxLines)).join('\n'));
  return pages;
}

// Fill each slide with consecutive paragraphs while keeping images in article order.
function paginateArticleBlocks(blocks, ctx, maxWidth, maxLines, getImageSlide) {
  const slides = [];
  let pending = [];
  function flushText() {
    if (!pending.length) return;
    const content = pending.join('\n\n');
    for (const text of splitArticleTextMeasured(content, ctx, maxWidth, maxLines)) {
      if (text.trim()) slides.push({ type: 'text', text });
    }
    pending = [];
  }
  for (const block of blocks) {
    if (block.type === 'text' && block.text?.trim()) pending.push(block.text.trim());
    else if (block.type === 'image') {
      const image = getImageSlide(block);
      if (image) { flushText(); slides.push(image); }
    }
  }
  flushText();
  return slides;
}

$('art-gen-carousel').onclick = () => {
  if (!currentArticle) return showToast('Load an article first.');
  const options = articleCarouselOptions();
  const height = options.format === 'square' ? 1080 : 1350;
  const measure = document.createElement('canvas').getContext('2d');
  const titleSize = Math.max(46, options.fontSize + 10);
  measure.font = `700 ${titleSize}px system-ui, sans-serif`;
  const titlePages = splitArticleTextMeasured([currentArticle.title, currentArticle.subtitle].filter(Boolean).join('\n\n'), measure, 900,
    Math.floor((height - 390) / Math.round(titleSize * 1.38)));
  const slides = titlePages.map((text, index) => ({ type: index ? 'text' : 'title', text }));
  const blocks = currentArticle.blocks?.length ? currentArticle.blocks : (currentArticle.paragraphs || []).map(item => ({ type: 'text', text: item.text }));
  measure.font = `500 ${options.fontSize}px system-ui, sans-serif`;
  const maxLines = Math.floor((height - 390) / Math.round(options.fontSize * 1.38));
  slides.push(...paginateArticleBlocks(blocks, measure, 900, maxLines, block => {
    if (!options.includeImages || !block.bounds || !originalImage) return null;
    const scale = originalImage.naturalWidth / Math.max(1, currentSourceMeta.postBox?.width || currentSourceMeta.viewportWidth || originalImage.naturalWidth);
    const x = (block.bounds.x + (currentArticle.captureOffsetX || 0)) * scale;
    const y = (block.bounds.y + (currentArticle.captureOffsetY || 0)) * scale;
    if (x < 0 || y < 0 || x + block.bounds.width * scale > originalImage.naturalWidth || y + block.bounds.height * scale > originalImage.naturalHeight) return null;
    return { type: 'image', bounds: block.bounds, text: block.caption || block.alt || '' };
  }));
  articleCarouselSlides = slides;
  selectedArticleSlide = 0;
  renderCarouselEditor();
  showToast(`${slides.length} editable carousel slides generated.`);
};

function renderCarouselEditor() {
  const wrap = $('article-carousel-wrap');
  wrap.replaceChildren();
  if (!articleCarouselSlides.length) { wrap.hidden = true; return; }
  selectedArticleSlide = Math.min(selectedArticleSlide, articleCarouselSlides.length - 1);
  const list = document.createElement('div');
  list.className = 'carousel-slide-list';
  articleCarouselSlides.forEach((slide, index) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'carousel-slide-item';
    button.setAttribute('aria-current', String(index === selectedArticleSlide));
    const title = document.createElement('strong');
    title.textContent = `Slide ${index + 1} · ${slide.type}`;
    const excerpt = document.createElement('span');
    excerpt.textContent = (slide.text || 'Image').replace(/\s+/g, ' ').slice(0, 72);
    button.append(title, excerpt);
    button.onclick = () => { selectedArticleSlide = index; renderCarouselEditor(); };
    list.append(button);
  });
  const editor = document.createElement('div');
  editor.className = 'carousel-edit-pane';
  const heading = document.createElement('div');
  heading.className = 'row-between';
  const label = document.createElement('strong');
  label.textContent = `Slide ${selectedArticleSlide + 1} of ${articleCarouselSlides.length}`;
  const add = document.createElement('button');
  add.type = 'button'; add.className = 'btn-ghost btn-sm'; add.textContent = '+ Text slide';
  add.onclick = () => { articleCarouselSlides.splice(selectedArticleSlide + 1, 0, { type: 'text', text: '' }); selectedArticleSlide++; renderCarouselEditor(); };
  heading.append(label, add);
  const preview = renderArticleCarouselSlide(articleCarouselSlides[selectedArticleSlide], selectedArticleSlide, articleCarouselSlides.length);
  preview.className = 'carousel-slide-preview';
  preview.setAttribute('aria-label', 'Selected carousel slide preview');
  const overflowNotice = document.createElement('p');
  overflowNotice.className = 'hint-text';
  overflowNotice.textContent = 'Text exceeds this slide. Split it or reduce the text size before export.';
  overflowNotice.hidden = preview.dataset.overflow !== 'true';
  const textLabel = document.createElement('label');
  textLabel.textContent = 'Slide text';
  const textarea = document.createElement('textarea');
  textarea.value = articleCarouselSlides[selectedArticleSlide].text || '';
  textarea.rows = 5;
  textarea.setAttribute('aria-label', 'Selected slide text');
  textarea.oninput = () => {
    articleCarouselSlides[selectedArticleSlide].text = textarea.value;
    const next = renderArticleCarouselSlide(articleCarouselSlides[selectedArticleSlide], selectedArticleSlide, articleCarouselSlides.length);
    overflowNotice.hidden = next.dataset.overflow !== 'true';
    preview.getContext('2d').clearRect(0, 0, preview.width, preview.height);
    preview.getContext('2d').drawImage(next, 0, 0);
    list.children[selectedArticleSlide]?.querySelector('span')?.replaceChildren(document.createTextNode(textarea.value.replace(/\s+/g, ' ').slice(0, 72)));
  };
  textLabel.append(textarea);
  const controls = document.createElement('div');
  controls.className = 'carousel-editor-actions';
  const action = (name, run, disabled = false) => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn-ghost btn-sm'; button.textContent = name; button.disabled = disabled;
    button.onclick = run; controls.append(button);
  };
  action('↑ Move up', () => {
    [articleCarouselSlides[selectedArticleSlide - 1], articleCarouselSlides[selectedArticleSlide]] =
      [articleCarouselSlides[selectedArticleSlide], articleCarouselSlides[selectedArticleSlide - 1]];
    selectedArticleSlide--; renderCarouselEditor();
  }, selectedArticleSlide === 0);
  action('↓ Move down', () => {
    [articleCarouselSlides[selectedArticleSlide + 1], articleCarouselSlides[selectedArticleSlide]] =
      [articleCarouselSlides[selectedArticleSlide], articleCarouselSlides[selectedArticleSlide + 1]];
    selectedArticleSlide++; renderCarouselEditor();
  }, selectedArticleSlide === articleCarouselSlides.length - 1);
  action('Duplicate', () => {
    articleCarouselSlides.splice(selectedArticleSlide + 1, 0, { ...articleCarouselSlides[selectedArticleSlide] });
    selectedArticleSlide++; renderCarouselEditor();
  });
  action('Split text at cursor', () => {
    const slide = articleCarouselSlides[selectedArticleSlide];
    if (slide.type === 'image') return showToast('Select a text slide to split it.');
    const offset = textarea.selectionStart;
    const before = textarea.value.slice(0, offset).trim();
    const after = textarea.value.slice(offset).trim();
    if (!before || !after) return showToast('Place the cursor between two parts of the text.');
    slide.text = before;
    articleCarouselSlides.splice(selectedArticleSlide + 1, 0, { type: 'text', text: after });
    selectedArticleSlide++; renderCarouselEditor();
  }, articleCarouselSlides[selectedArticleSlide].type === 'image');
  action('Export slide', async () => {
    try {
      const result = renderArticleCarouselSlide(articleCarouselSlides[selectedArticleSlide], selectedArticleSlide, articleCarouselSlides.length);
      if (result.dataset.overflow === 'true') throw Error('Split the slide or reduce text size before export.');
      const type = $('art-slide-file-type').value;
      const mime = type === 'jpg' ? 'image/jpeg' : type === 'webp' ? 'image/webp' : 'image/png';
      const blob = await canvasToBlob(result, mime);
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = `DECUPAT-slide-${String(selectedArticleSlide + 1).padStart(2, '0')}.${type}`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
      showToast('Slide exported.');
    } catch (error) { showToast(`Slide export failed: ${error.message}`); }
  });
  action('Remove', () => {
    if (articleCarouselSlides.length === 1) return showToast('Keep at least one slide.');
    articleCarouselSlides.splice(selectedArticleSlide, 1); renderCarouselEditor();
  }, articleCarouselSlides.length === 1);
  editor.append(heading, preview, overflowNotice, textLabel, controls);
  wrap.append(list, editor);
  wrap.hidden = false;
}

function wrapCanvasText(ctx, text, x, y, maxWidth, lineHeight, maxLines) {
  const pages = splitArticleTextMeasured(text, ctx, maxWidth, maxLines);
  const lines = (pages[0] || '').split('\n');
  if (pages.length > 1 && lines.length) {
    let last = lines[lines.length - 1];
    while (last && ctx.measureText(`${last}…`).width > maxWidth) last = Array.from(last).slice(0, -1).join('');
    lines[lines.length - 1] = `${last}…`;
  }
  lines.forEach((value, index) => ctx.fillText(value, x, y + index * lineHeight));
}

function renderArticleCarouselSlide(slide, index, total) {
  const canvas = document.createElement('canvas');
  canvas.width = 1080;
  canvas.height = $('art-slide-format').value === 'square' ? 1080 : 1350;
  const ctx = canvas.getContext('2d');
  const options = articleCarouselOptions();
  const brand = options.showBrand ? (activeWorkspace?.branding?.clientName || '') : '';

  ctx.fillStyle = options.background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = options.accent;
  ctx.fillRect(0, 0, 16, canvas.height);

  ctx.fillStyle = options.accent;
  ctx.font = '700 34px system-ui, sans-serif';
  if (brand) ctx.fillText(brand.toUpperCase(), 90, 140);
  ctx.font = '600 28px system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(`${index + 1} / ${total}`, 990, 140);
  ctx.textAlign = 'left';

  ctx.fillStyle = options.ink;
  if (slide.type === 'image' && originalImage) {
    const scale = originalImage.naturalWidth / Math.max(1, currentSourceMeta.postBox?.width || currentSourceMeta.viewportWidth || originalImage.naturalWidth);
    const x = Math.round((slide.bounds.x + (currentArticle.captureOffsetX || 0)) * scale);
    const y = Math.round((slide.bounds.y + (currentArticle.captureOffsetY || 0)) * scale);
    const w = Math.round(slide.bounds.width * scale);
    const h = Math.round(slide.bounds.height * scale);
    if (w > 0 && h > 0 && x >= 0 && y >= 0 && x + w <= originalImage.naturalWidth && y + h <= originalImage.naturalHeight) {
      const area = { x: 90, y: 220, w: 900, h: canvas.height - 420 };
      const fit = Math.min(area.w / w, area.h / h);
      const dw = w * fit, dh = h * fit;
      ctx.drawImage(originalImage, x, y, w, h, area.x + (area.w - dw) / 2, area.y + (area.h - dh) / 2, dw, dh);
    }
    ctx.font = '500 30px system-ui, sans-serif';
    canvas.dataset.overflow = String(splitArticleTextMeasured(slide.text, ctx, 900, 2).length > 1);
    wrapCanvasText(ctx, slide.text, 90, canvas.height - 165, 900, 38, 2);
  } else {
    const size = slide.type === 'title' ? Math.max(46, options.fontSize + 10) : options.fontSize;
    const lineHeight = Math.round(size * 1.38);
    ctx.font = `${slide.type === 'title' ? '700' : '500'} ${size}px system-ui, sans-serif`;
    const maxLines = Math.floor((canvas.height - 390) / lineHeight);
    canvas.dataset.overflow = String(splitArticleTextMeasured(slide.text, ctx, 900, maxLines).length > 1);
    wrapCanvasText(ctx, slide.text, 90, 270, 900, lineHeight, maxLines);
  }

  ctx.fillStyle = options.accent;
  ctx.fillRect(90, canvas.height - 112, 900, 4);
  ctx.font = '500 25px system-ui, sans-serif';
  ctx.fillText(currentArticle.publication || 'Article', 90, canvas.height - 62);
  if (options.watermark) drawWatermarkOverlay(ctx, canvas.width, canvas.height, getWatermarkComposition());
  return canvas;
}

function canvasToBlob(canvas, type = 'image/png') {
  let output = canvas;
  if (type === 'image/jpeg') {
    output = document.createElement('canvas');
    output.width = canvas.width; output.height = canvas.height;
    const context = output.getContext('2d');
    if (!context) return Promise.reject(new Error('Could not prepare the JPEG image.'));
    context.fillStyle = '#ffffff'; context.fillRect(0, 0, output.width, output.height);
    context.drawImage(canvas, 0, 0);
  }
  return new Promise((resolve, reject) => output.toBlob(blob => {
    if (!blob) return reject(new Error('Canvas export failed.'));
    if (blob.type && blob.type !== type) return reject(new Error('This image format is not supported by the browser.'));
    resolve(blob);
  }, type, 0.95));
}

$('art-export-zip').onclick = async () => {
  if (!currentArticle) return showToast('Load an article first.');
  if (!articleCarouselSlides.length) $('art-gen-carousel').click();
  if (!articleCarouselSlides.length) return showToast('No article text available for carousel export.');
  if (typeof JSZip === 'undefined') return showToast('ZIP exporter is unavailable.');
  try {
    const zip = new JSZip();
    const manifest = {
      product: 'DECUPAT',
      version: VERSION,
      title: currentArticle.title,
      publication: currentArticle.publication,
      sourceUrl: currentArticle.sourceUrl,
      exportedAt: new Date().toISOString(),
      slides: articleCarouselSlides.length,
      size: `1080x${$('art-slide-format').value === 'square' ? 1080 : 1350}`,
      fileType: $('art-slide-file-type').value,
      options: articleCarouselOptions()
    };
    for (let i = 0; i < articleCarouselSlides.length; i++) {
      const canvas = renderArticleCarouselSlide(articleCarouselSlides[i], i, articleCarouselSlides.length);
      if (canvas.dataset.overflow === 'true') throw Error(`Slide ${i + 1} has too much text. Split it or reduce text size.`);
      const type = $('art-slide-file-type').value;
      const mime = type === 'jpg' ? 'image/jpeg' : type === 'webp' ? 'image/webp' : 'image/png';
      zip.file(`slide-${String(i + 1).padStart(2, '0')}.${type}`, await canvasToBlob(canvas, mime));
    }
    zip.file('manifest.json', JSON.stringify(manifest, null, 2));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 6 } });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const base = (currentArticle.title || 'article-carousel').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 64) || 'article-carousel';
    a.href = url;
    a.download = `${base}-DECUPAT-carousel.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    showToast('Carousel ZIP exported locally.');
  } catch (error) {
    console.error(error);
    showToast(error.message || 'Carousel ZIP export failed.');
  }
};
$('art-export-pdf').onclick = async () => {
  if (!currentArticle) return showToast('Load an article first.');
  if (!originalImage) return showToast('Capture an article first.');
  try {
    const blob = await decupatImagePdf(originalImage);
    const name = `${safeSegment(currentArticle.title, 'article')}-DECUPAT.pdf`;
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    showToast(`PDF exported: ${name}`);
  } catch (error) {
    console.error(error);
    showToast(`PDF export failed: ${error.message}`);
  }
};
$('art-save-lib').onclick = async () => {
  if (!currentArticle) return;
  await DecupatDB.putOne('items', {
    id: 'art-' + crypto.randomUUID().slice(0, 8),
    workspaceId: activeWorkspace.id,
    type: 'article',
    title: currentArticle.title,
    platform: currentArticle.publication,
    author: currentArticle.author,
    sourceUrl: currentArticle.sourceUrl,
    client: activeWorkspace.branding.clientName,
    createdAt: new Date().toISOString()
  });
  showToast('Article saved to Projects.');
};

$('ad-save-btn').onclick = async () => {
  const title = $('ad-title').value.trim();
  if (!title) return showToast('Enter an ad title.');
  await DecupatDB.putOne('items', {
    id: 'ad-' + crypto.randomUUID().slice(0, 8),
    workspaceId: activeWorkspace.id,
    type: 'ad',
    title,
    author: $('ad-brand').value.trim(),
    platform: $('ad-platform').value.trim() || 'iSpot.tv',
    sourceUrl: $('ad-url').value.trim(),
    meta: { duration: Number($('ad-duration').value) || 30, resolution: $('ad-res').value.trim() },
    client: activeWorkspace.branding.clientName,
    createdAt: new Date().toISOString()
  });
  renderAdComparison();
  showToast('Ad creative saved to Projects.');
};

async function renderAdComparison() {
  const ads = (await DecupatDB.getAll('items')).filter(i => i.workspaceId === activeWorkspace?.id && i.type === 'ad');
  const selA = $('ad-cmp-a'), selB = $('ad-cmp-b');
  if (!selA || !selB) return;
  [selA, selB].forEach(s => { s.innerHTML = ads.map(a => `<option value="${a.id}">${a.author || 'Brand'} — ${a.title}</option>`).join(''); });
  if (ads.length < 2) { $('ad-cmp-result').textContent = 'Save at least 2 ads to compare.'; return; }
  selB.selectedIndex = 1;
  const draw = () => {
    const a = ads.find(x => x.id === selA.value), b = ads.find(x => x.id === selB.value);
    if (!a || !b) return;
    $('ad-cmp-result').innerHTML = `
      <table style="width:100%;font-size:12px;border-collapse:collapse">
        <tr><th align="left">Metric</th><th align="left">${a.title}</th><th align="left">${b.title}</th></tr>
        <tr><td>Brand</td><td>${a.author || '—'}</td><td>${b.author || '—'}</td></tr>
        <tr><td>Duration</td><td>${a.meta?.duration || 0}s</td><td>${b.meta?.duration || 0}s</td></tr>
        <tr><td>Resolution</td><td>${a.meta?.resolution || '—'}</td><td>${b.meta?.resolution || '—'}</td></tr>
        <tr><td>Platform</td><td>${a.platform}</td><td>${b.platform}</td></tr>
      </table>`;
  };
  selA.onchange = draw; selB.onchange = draw; draw();
}

// --- Library & CSV Reports ---
async function renderLibrary() {
  const q = ($('lib-search').value || '').toLowerCase();
  const type = $('lib-filter-type').value;
  const all = (await DecupatDB.getAll('items')).filter(i => i.workspaceId === activeWorkspace?.id);
  const filtered = all.filter(i => (type === 'all' || i.type === type) && (!q || JSON.stringify(i).toLowerCase().includes(q)));

  const wrap = $('lib-items');
  wrap.innerHTML = filtered.length ? '' : '<div class="card muted">No saved assets in this workspace yet.</div>';
  filtered.forEach(it => {
    const c = document.createElement('div');
    c.className = 'card form-stack';
    c.innerHTML = `
      ${it.thumb ? `<img src="${it.thumb}" style="width:100%;height:130px;object-fit:cover;border-radius:6px">` : ''}
      <div class="row-between"><span class="badge-local">${it.type.toUpperCase()}</span><span class="muted">${(it.createdAt || '').slice(0, 10)}</span></div>
      <strong>${it.title}</strong>
      <div class="muted">${it.platform || ''} · ${it.client || ''}</div>
      <button class="btn-ghost btn-sm" data-del="${it.id}">Delete</button>
    `;
    c.querySelector('[data-del]').onclick = async () => { await DecupatDB.deleteOne('items', it.id); renderLibrary(); renderWorkspaces(); };
    wrap.append(c);
  });
}
$('lib-search').oninput = renderLibrary;
$('lib-filter-type').onchange = renderLibrary;
$('lib-export-csv').onclick = async () => {
  const items = (await DecupatDB.getAll('items')).filter(i => i.workspaceId === activeWorkspace?.id);
  const rows = [['ID', 'Type', 'Title', 'Platform', 'Author', 'Client', 'URL', 'Date', 'Hash']];
  items.forEach(i => rows.push([i.id, i.type, i.title, i.platform || '', i.author || '', i.client || '', i.sourceUrl || '', i.createdAt || '', i.hash || '']));
  const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
  const filename = `decupat-report-${safeSegment(activeWorkspace.name, 'workspace')}.csv`;
  if (await writeToSaveFolder([activeWorkspace.name, 'reports'], filename, csv, true)) {
    showToast(`Saved CSV to ${activeWorkspace.name}/reports/${filename}`);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = filename; a.click();
};

// --- Custom Local Save Folder & Settings ---
function safeSegment(name, fallback = 'DECUPAT') {
  return (name || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').trim().slice(0, 60) || fallback;
}
async function loadSavedDirHandle() {
  if (cachedDirHandle) return cachedDirHandle;
  const rec = await DecupatDB.getOne('handles', 'save-folder');
  const handle = rec?.handle;
  cachedDirHandle = handle?.kind === 'directory' && typeof handle.getFileHandle === 'function' ? handle : null;
  if (rec && !cachedDirHandle) await DecupatDB.deleteOne('handles', 'save-folder');
  return cachedDirHandle;
}
async function ensureDirPermission(handle, requestIfNeeded = true) {
  if (!handle || handle.kind !== 'directory') return false;
  const opts = { mode: 'readwrite' };
  try {
    if (typeof handle.queryPermission === 'function' && (await handle.queryPermission(opts)) === 'granted') return true;
    if (!requestIfNeeded || typeof handle.requestPermission !== 'function') return false;
    return (await handle.requestPermission(opts)) === 'granted';
  } catch (error) {
    console.warn('DECUPAT folder permission check failed:', error);
    return false;
  }
}
async function writeToSaveFolder(subfolders, filename, data, requestIfNeeded = true) {
  const root = await loadSavedDirHandle();
  if (!root) return false;
  if (!(await ensureDirPermission(root, requestIfNeeded))) return false;
  try {
    let dir = root;
    for (const seg of subfolders) dir = await dir.getDirectoryHandle(safeSegment(seg), { create: true });
    const fh = await dir.getFileHandle(safeSegment(filename, 'export.bin'), { create: true });
    const writable = await fh.createWritable();
    await writable.write(data);
    await writable.close();
    return true;
  } catch (error) {
    console.warn('DECUPAT custom-folder write failed; using browser download fallback:', error);
    return false;
  }
}
async function syncWorkspacesToFolder(requestIfNeeded = false) {
  // Check folder & request permission FIRST while user gesture is active
  const root = await loadSavedDirHandle();
  if (!root) return { ok: false, reason: 'no-folder' };
  const permitted = await ensureDirPermission(root, requestIfNeeded);
  if (!permitted) return { ok: false, reason: 'permission-denied' };

  if (!requestIfNeeded) {
    const { autoSyncFolder = true } = await chrome.storage.local.get('autoSyncFolder');
    if (!autoSyncFolder) return { ok: false, reason: 'disabled' };
  }

  const allWorkspaces = await DecupatDB.getAll('workspaces');
  const allItems = await DecupatDB.getAll('items');
  const payload = JSON.stringify({
    version: VERSION,
    syncedAt: new Date().toISOString(),
    workspaces: allWorkspaces,
    itemsCount: allItems.length
  }, null, 2);

  const fh = await root.getFileHandle('workspaces.json', { create: true });
  const writable = await fh.createWritable();
  await writable.write(payload);
  await writable.close();

  const stamp = new Date().toLocaleTimeString();
  if ($('save-folder-status')) {
    $('save-folder-status').textContent = `Active folder: ${root.name} · Synced workspaces.json at ${stamp}`;
  }
  return { ok: true, folderName: root.name, stamp };
}

async function updateSaveFolderStatus() {
  const root = await loadSavedDirHandle();
  const el = $('save-folder-status');
  if (!el) return;
  if (!root) { el.textContent = 'No folder selected (exports use browser Downloads).'; return; }
  try {
    const perm = typeof root.queryPermission === 'function'
      ? await root.queryPermission({ mode: 'readwrite' })
      : 'prompt';
    el.textContent = perm === 'granted'
      ? `Active folder: ${root.name} (Ready)`
      : `Selected folder: ${root.name} (Click Sync Now to authorize)`;
  } catch {
    cachedDirHandle = null;
    await DecupatDB.deleteOne('handles', 'save-folder');
    el.textContent = 'The previously selected folder is unavailable. Choose it again.';
  }
}

$('set-choose-folder').onclick = async () => {
  if (!window.showDirectoryPicker) return showToast('File System Access API not supported.');
  const btn = $('set-choose-folder');
  btn.disabled = true;
  try {
    const handle = await window.showDirectoryPicker({
      id: 'decupat-exports-v2',
      mode: 'readwrite',
      startIn: 'documents'
    });
    if (!handle || handle.kind !== 'directory') throw new TypeError('The selected location is not a folder.');

    // Permission must be confirmed immediately, while this click still has user activation.
    const permitted = await ensureDirPermission(handle, true);
    if (!permitted) throw new DOMException('Write permission was not granted for this folder.', 'NotAllowedError');

    cachedDirHandle = handle;
    const res = await syncWorkspacesToFolder(true);
    if (!res.ok) throw new Error('The folder was selected, but DECUPAT could not write to it.');
    await DecupatDB.putOne('handles', { id: 'save-folder', handle });
    await updateSaveFolderStatus();
    showToast(`Save folder set to "${handle.name}" and workspaces.json was created.`);
  } catch (e) {
    if (e.name === 'AbortError') {
      showToast('Folder selection cancelled. Open a real folder, then press Select Folder.');
    } else if (e.name === 'SecurityError') {
      showToast('Browser blocked the folder prompt. Click Choose Save Folder again.');
    } else if (e.name === 'NotAllowedError') {
      showToast('Folder access was denied. Choose a normal folder inside Documents and allow write access.');
    } else {
      showToast('Folder error: ' + (e.message || String(e)));
    }
    await updateSaveFolderStatus();
  } finally {
    btn.disabled = false;
  }
};

$('set-sync-folder').onclick = async () => {
  const btn = $('set-sync-folder');
  btn.disabled = true;
  try {
    const res = await syncWorkspacesToFolder(true);
    if (res.ok) {
      showToast(`Synced workspaces.json to "${res.folderName}".`);
    } else if (res.reason === 'no-folder') {
      showToast('Choose a Save Folder first.');
    } else if (res.reason === 'permission-denied') {
      showToast('Folder write permission was denied. Click Sync Now and allow access.');
      await updateSaveFolderStatus();
    }
  } catch (e) {
    showToast('Sync failed: ' + (e.message || String(e)));
  } finally {
    btn.disabled = false;
  }
};
$('set-clear-folder').onclick = async () => { cachedDirHandle = null; await DecupatDB.deleteOne('handles', 'save-folder'); await updateSaveFolderStatus(); };
$('set-autosync-folder').onchange = () => chrome.storage.local.set({ autoSyncFolder: $('set-autosync-folder').checked });
$('set-capture-margin').onchange = () => chrome.storage.local.set({ defaultCaptureMargin: Number($('set-capture-margin').value) });

async function renderSettings() {
  const { autoSyncFolder = true, defaultCaptureMargin = 3 } = await chrome.storage.local.get(['autoSyncFolder', 'defaultCaptureMargin']);
  $('set-autosync-folder').checked = autoSyncFolder;
  $('set-capture-margin').value = String([0, 3, 8, 16].includes(defaultCaptureMargin) ? defaultCaptureMargin : 3);
  await updateSaveFolderStatus();
  if (navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    $('storage-usage').textContent = `Local storage used: ${((est.usage || 0) / 1048576).toFixed(2)} MB`;
  }
  $('version-history-list').innerHTML = RELEASE_HISTORY.map(r =>
    `<div style="margin-bottom:10px"><strong>v${r.version}</strong> (${r.date})<ul>${r.notes.map(n => `<li>${n}</li>`).join('')}</ul></div>`
  ).join('');
}
$('set-export-json').onclick = async () => {
  const data = { workspaces: await DecupatDB.getAll('workspaces'), exportedAt: new Date().toISOString(), version: VERSION };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  a.download = `decupat-settings-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
};
$('set-import-json').addEventListener('change', async e => {
  const f = e.target.files?.[0];
  if (!f) return;
  const parsed = JSON.parse(await f.text());
  for (const ws of (parsed.workspaces || [])) await DecupatDB.putOne('workspaces', ws);
  await loadWorkspaces(); renderWorkspaces(); showToast('Settings imported.');
});

// --- DOM-Protected Auto-Trim Blank Vertical Bands ---
function trimBlankVerticalBands(srcCanvas, protectedBounds = null) {
  srcCanvas.__decupatTrimTop = 0;
  const w = srcCanvas.width, h = srcCanvas.height;
  if (w < 10 || h < 40) return srcCanvas;
  const sctx = srcCanvas.getContext('2d', { willReadFrequently: true });
  const data = sctx.getImageData(0, 0, w, h).data;

  const bl = ((h - 1) * w + 2) * 4;
  const br = ((h - 1) * w + (w - 3)) * 4;
  if (Math.abs(data[bl] - data[br]) > 10 || Math.abs(data[bl + 1] - data[br + 1]) > 10 || Math.abs(data[bl + 2] - data[br + 2]) > 10) {
    return srcCanvas;
  }

  const bgR = data[bl], bgG = data[bl + 1], bgB = data[bl + 2];
  const tol = 8;
  const stepX = Math.max(1, Math.floor(w / 360));
  const rowHasContent = y => {
    const rowOff = y * w * 4;
    for (let x = 2; x < w - 2; x += stepX) {
      const i = rowOff + x * 4;
      if (Math.abs(data[i] - bgR) > tol || Math.abs(data[i + 1] - bgG) > tol || Math.abs(data[i + 2] - bgB) > tol) return true;
    }
    return false;
  };

  let bottom = h - 1;
  while (bottom > 20 && !rowHasContent(bottom)) bottom--;
  let top = 0;
  while (top < bottom - 20 && !rowHasContent(top)) top++;

  if (protectedBounds) {
    if (Number.isFinite(protectedBounds.maxBottom)) bottom = Math.max(bottom, Math.min(h - 1, protectedBounds.maxBottom));
    if (Number.isFinite(protectedBounds.minTop)) top = Math.min(top, Math.max(0, protectedBounds.minTop));
  }

  const padTop = Math.min(top, 12);
  const padBottom = Math.min(h - 1 - bottom, 12);
  const newY = Math.max(0, top - padTop);
  const newH = Math.min(h - newY, (bottom - newY) + 1 + padBottom);
  if (newH >= h - 8 || newH < 40) return srcCanvas;

  const out = document.createElement('canvas');
  out.width = w; out.height = newH;
  out.getContext('2d').drawImage(srcCanvas, 0, newY, w, newH, 0, 0, w, newH);
  out.__decupatTrimTop = newY;
  return out;
}

// --- Incoming Payloads from Worker ---
function setStudioCaptureProgress(label, percent, visible = true) {
  $('studio-capture-progress').hidden = !visible;
  $('studio-capture-progress-label').textContent = label;
  $('studio-capture-progress-bar').value = percent;
}
async function handlePayload(payload) {
  if (!payload) return;
  if (payload.type === 'quick-screenshot' || payload.type === 'social-post') {
    activateModule(payload.articleCapture ? 'article' : 'capture');
    setStudioCaptureProgress('Decoding captured frames…', 5);
    await new Promise(requestAnimationFrame);
    try {
    let dataUrl = payload.dataUrl;
    let cardMediaBounds = null;
    let cardAvatarBounds = null;
    if (payload.slices?.length) {
      let decoded = 0;
      const imgs = await Promise.all(payload.slices.map(s => loadImg(s.dataUrl).then(img => {
        decoded++;
        setStudioCaptureProgress(`Decoding page frames · ${decoded}/${payload.slices.length}`, 5 + Math.round(decoded / payload.slices.length * 35));
        return img;
      })));
      setStudioCaptureProgress('Stitching full page…', 45);
      const scale = imgs[0].naturalWidth / Math.max(1, payload.viewportWidth || imgs[0].naturalWidth);
      const c = document.createElement('canvas');
      c.width = imgs[0].naturalWidth;
      c.height = Math.min(16384, Math.round((payload.totalHeight || payload.viewportHeight) * scale));
      const cctx = c.getContext('2d');
      let covered = 0;
      payload.slices.forEach((s, i) => {
        const image = imgs[i];
        const sourceTop = Math.max(0, covered - s.y);
        const destination = s.y + sourceTop;
        const height = Math.min(image.naturalHeight / scale - sourceTop, c.height / scale - destination);
        if (height > 0) {
          cctx.drawImage(image, 0, Math.round(sourceTop * scale), image.naturalWidth, Math.round(height * scale), 0, Math.round(destination * scale), image.naturalWidth, Math.round(height * scale));
          covered = destination + height;
        }
      });
      dataUrl = c.toDataURL('image/png');
    }

    let loadedImg = null;
    const sampledBg = payload.bgColor || null;
    if (payload.type === 'social-post' && payload.postSlices?.length && payload.postBox) {
      const box = payload.postBox;
      let decoded = 0;
      const sliceImgs = await Promise.all(payload.postSlices.map(s => loadImg(s.dataUrl).then(img => {
        decoded++;
        setStudioCaptureProgress(`Decoding post frames · ${decoded}/${payload.postSlices.length}`, 5 + Math.round(decoded / payload.postSlices.length * 35));
        return img;
      })));
      setStudioCaptureProgress('Stitching selected content…', 45);
      const scale = sliceImgs[0].naturalWidth / Math.max(1, box.viewportWidth || sliceImgs[0].naturalWidth);
      const outW = Math.max(1, Math.round(box.width * scale));
      const outH = Math.min(payload.articleCapture ? 30000 : 16000, Math.max(1, Math.round(box.height * scale)));
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = outW; cropCanvas.height = outH;
      const cropCtx = cropCanvas.getContext('2d');
      cropCtx.fillStyle = payload.bgColor || '#FFFFFF';
      cropCtx.fillRect(0, 0, outW, outH);

      let articleCovered = 0;
      payload.postSlices.forEach((s, idx) => {
        const img = sliceImgs[idx];
        const sx = Math.max(0, Math.round(s.relLeft * scale));
        if (payload.articleCapture) {
          const sourceTop = Math.max(0, s.relTop, articleCovered + s.relTop);
          const destination = sourceTop - s.relTop;
          const height = Math.min(img.naturalHeight / scale - sourceTop, box.height - destination);
          const width = Math.min(img.naturalWidth - sx, outW);
          if (width > 0 && height > 0) {
            cropCtx.drawImage(img, sx, Math.round(sourceTop * scale), width, Math.round(height * scale), 0, Math.round(destination * scale), width, Math.round(height * scale));
            articleCovered = destination + height;
          }
          return;
        }
        const visTop = Math.max(0, s.relTop);
        const sy = Math.round(visTop * scale);
        const destY = Math.round((visTop - s.relTop) * scale);
        const sh = Math.min(img.naturalHeight - sy, outH - destY);
        const sw = Math.min(img.naturalWidth - sx, outW);
        if (sw > 0 && sh > 0) cropCtx.drawImage(img, sx, sy, sw, sh, 0, destY, sw, sh);
      });

      const protectedBounds = box.mediaBounds ? {
        minTop: Math.max(0, Math.floor(box.mediaBounds.minTop * scale)),
        maxBottom: Math.min(outH - 1, Math.ceil(box.mediaBounds.maxBottom * scale)),
        minLeft: Math.max(0, Math.floor((box.mediaBounds.minLeft || 0) * scale)),
        maxRight: Math.min(outW, Math.ceil((box.mediaBounds.maxRight || box.width) * scale))
      } : null;
      // Preserve all captured pixels. Uniform edge colors alone do not prove that
      // a region is artificial; the user can crop explicitly in Studio.
      const trimmed = cropCanvas;
      const trimTop = 0;
      cardMediaBounds = protectedBounds ? {
        minTop: Math.max(0, protectedBounds.minTop - trimTop),
        maxBottom: Math.min(trimmed.height, protectedBounds.maxBottom - trimTop),
        minLeft: protectedBounds.minLeft,
        maxRight: protectedBounds.maxRight
      } : null;
      const protectedAvatar = box.avatarBounds ? {
        top: Math.max(0, Math.floor(box.avatarBounds.top * scale)),
        bottom: Math.min(outH, Math.ceil(box.avatarBounds.bottom * scale)),
        left: Math.max(0, Math.floor(box.avatarBounds.left * scale)),
        right: Math.min(outW, Math.ceil(box.avatarBounds.right * scale))
      } : null;
      cardAvatarBounds = protectedAvatar ? {
        top: Math.max(0, protectedAvatar.top - trimTop),
        bottom: Math.min(trimmed.height, protectedAvatar.bottom - trimTop),
        left: protectedAvatar.left,
        right: protectedAvatar.right
      } : null;
      dataUrl = trimmed.toDataURL('image/png');
      loadedImg = await loadImg(dataUrl);
    } else {
      loadedImg = await loadImg(dataUrl);
    }

    if (payload.type === 'social-post') {
      socialRawImage = loadedImg;
      socialCardImage = loadedImg;
      const requestedPreset = [...$('ss-preset').options].some(option => option.value === payload.outputPreset) ? payload.outputPreset : 'ig-portrait';
      $('ss-preset').value = payload.articleCapture ? 'original' : requestedPreset;
      if ($('ss-preset').value === 'custom') {
        $('ss-custom-w').value = Math.max(200, Math.min(8192, Number(payload.customWidth) || 1080));
        $('ss-custom-h').value = Math.max(200, Math.min(8192, Number(payload.customHeight) || 1080));
      }
      $('ss-custom-size').hidden = $('ss-preset').value !== 'custom';
      $('ss-fit-mode').value = 'contain';
      currentImage = socialRawImage;
    } else {
      socialRawImage = null;
      socialCardImage = null;
      currentImage = loadedImg;
    }
    originalImage = currentImage;
    currentArticle = payload.articleCapture ? payload.articleData || null : null;
    articleCarouselSlides = [];
    $('article-carousel-wrap').innerHTML = '';
    $('article-carousel-wrap').hidden = true;
    $('screenshot-article-actions').hidden = !currentArticle;
    $('article-carousel-settings').hidden = !currentArticle;
    if (currentArticle) useArticleThemeColors();
    cropSelection = null;
    resetImgTransform();
    annotations = []; redoStack = [];
    setStudioCaptureProgress('Checking capture integrity…', 80);
    const hash = await DecupatDB.sha256Blob(await (await fetch(dataUrl)).blob());
    currentSourceMeta = { ...payload, hash, sampledBg, cardMediaBounds, cardAvatarBounds };
    $('integrity-bar').textContent = `Integrity SHA-256: ${hash}`;
    if (payload.text || payload.engagements?.length) {
      $('post-text-box').hidden = false;
      const engLine = payload.engagements?.length ? `Engagements: ${payload.engagements.join(' · ')}\n\n` : '';
      $('post-text-area').value = engLine + (payload.text || '');
      $('btn-copy-post-text').onclick = () => { navigator.clipboard.writeText($('post-text-area').value); showToast('Post text copied.'); };
    } else {
      $('post-text-box').hidden = true;
    }
    activateModule(payload.articleCapture ? 'article' : 'capture');
    updateCropUI();
    setStudioCaptureProgress('Rendering Studio preview…', 92);
    await renderCanvas();
    setStudioCaptureProgress('Capture ready', 100);
    setTimeout(() => setStudioCaptureProgress('', 0, false), 1400);
    const modeLabel = payload.articleCapture
      ? 'Original article screenshot ready — text actions are above the capture.'
      : payload.type === 'social-post'
      ? 'Original post capture ready — natural size, no reconstruction.'
      : 'Capture loaded — use Crop SS or drag/zoom to adjust.';
    showToast(modeLabel);
    } catch (error) {
      setStudioCaptureProgress(`Capture could not be prepared: ${error.message || error}`, 0);
      showToast('Capture preparation failed.');
      throw error;
    }
  }
  if (payload.type === 'article-extract') {
    renderArticle(payload);
    currentSourceMeta = {};
    activateModule('article');
  }
}

let finishStudioBoot;
const studioBootReady = new Promise(resolve => { finishStudioBoot = resolve; });
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== 'studio' || msg.type !== 'navigate') return;
  (async () => {
    const boot = await studioBootReady;
    if (boot.error) throw Error(boot.error);
    activateModule(msg.module);
    if (msg.payload) await handlePayload(msg.payload);
    return { ok: true };
  })().then(reply, error => reply({ error: error.message || String(error) }));
  return true;
});

// --- Boot ---
(async () => {
  await loadWorkspaces();
  const { studioTheme, pendingStudioPayload } = await chrome.storage.local.get(['studioTheme', 'pendingStudioPayload']);
  const theme = studioTheme === 'system' || DECUPAT_THEMES[studioTheme] ? (studioTheme || 'elven-silver') : 'elven-silver';
  document.documentElement.dataset.theme = theme;
  $('theme-select').value = theme;

  // Release notes remain available from Settings; Studio opens directly.

  const initial = location.hash.replace('#', '') || 'capture';
  activateModule(initial);
  syncBrandingUI();
  updateVideoDurationUI();
  renderCanvas();

  if (pendingStudioPayload) {
    await handlePayload(pendingStudioPayload);
    await chrome.storage.local.remove('pendingStudioPayload');
  }
  finishStudioBoot({ ok: true });
})().catch(error => {
  const message = `Studio initialization failed: ${error.message || String(error)}`;
  console.error(message, error);
  finishStudioBoot({ error: message });
  const status = document.getElementById('studio-capture-progress-label');
  if (status) { status.textContent = message; document.getElementById('studio-capture-progress').hidden = false; }
});
