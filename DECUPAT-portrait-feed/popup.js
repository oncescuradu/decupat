const $ = id => document.getElementById(id);
let mode = 'range', busy = false, tabId = null, polling = false;

function seconds(value) {
  if (!/^\d{2}:[0-5]\d:[0-5]\d$/.test(value.trim())) throw Error('Use hh:mm:ss, for example 00:01:30.');
  return value.trim().split(':').reduce((n, x) => n * 60 + Number(x), 0);
}
function format(value) {
  const n = Math.max(0, Math.floor(value || 0));
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, '0')).join(':');
}
function updateDuration() {
  $('range-fields').hidden = mode === 'now';
  $('now-fields').hidden = mode !== 'now';
  $('range-mode').setAttribute('aria-pressed', mode === 'range');
  $('now-mode').setAttribute('aria-pressed', mode === 'now');
  try {
    const d = mode === 'now' ? seconds($('length').value) : seconds($('end').value) - seconds($('start').value);
    $('duration').textContent = d >= 0 ? format(d) : 'Invalid range';
  } catch { $('duration').textContent = 'Check times'; }
}
async function persist() {
  await chrome.storage.local.set({
    preferences: { mode, start: $('start').value, end: $('end').value, length: $('length').value, filename: $('filename').value, quality: $('quality').value }
  });
}
function showState(state) {
  busy = !!state?.busy;
  $('settings').hidden = busy;
  $('progress').hidden = !busy;
  $('status').textContent = state?.message || 'Ready when you are.';
  if (state?.width) {
    $('video-source').textContent = `${state.platform || 'Video'} · ${state.width} × ${state.height}`;
  }
  if (busy) {
    const elapsed = state.elapsed || 0, total = state.duration || 0;
    const saving = state.phase === 'saving';
    $('elapsed').textContent = format(saving ? total : elapsed);
    $('total').textContent = '/ ' + format(total);
    $('bar').value = saving ? 100 : total ? Math.min(100, elapsed / total * 100) : 0;
    $('phase').textContent = saving ? 'Finishing your clip…' : state.phase === 'recording' ? '● Recording' : 'Preparing…';
    $('remaining').textContent = saving ? 'Encoding the file. The save dialog opens next.' : total ? `${format(Math.max(0, total - elapsed))} remaining` : 'Connecting to the player…';
    $('stop').disabled = saving || state.phase !== 'recording';
  }
}
function showCaptureProgress(progress) {
  if (!progress || (tabId && progress.tabId !== tabId)) {
    $('capture-progress').hidden = true;
    return;
  }
  $('capture-progress').hidden = false;
  $('capture-progress-label').textContent = progress.label || 'Capturing…';
  $('capture-progress-count').textContent = progress.phase === 'error'
    ? 'Check the page and retry'
    : `${progress.current || 0} / ${progress.total || 0}`;
  $('capture-progress-bar').value = progress.total ? Math.round((progress.current || 0) / progress.total * 100) : 0;
}
async function rpc(m) {
  const r = await chrome.runtime.sendMessage({ target: 'worker', ...m });
  if (!r || r.error) throw Error(r?.error || 'The recorder did not respond.');
  return r;
}
async function preview() {
  if (!tabId) throw Error('No video tab selected.');
  const p = await rpc({ type: 'preview', tabId });
  $('video-source').textContent = `${p.platform} · ${p.width} × ${p.height}`;
  if (p.live && !busy) { mode = 'now'; updateDuration(); $('status').textContent = 'Live stream detected. Choose a duration and record from now.'; }
  return p;
}

$('open-studio').onclick = async () => {
  try { await rpc({ type: 'openStudio', module: 'capture' }); window.close(); }
  catch (e) { $('status').textContent = e.message; }
};
function showFloatingBarState(visible, available = true) {
  const toggle = $('toggle-bar');
  toggle.setAttribute('aria-checked', String(!!visible));
  toggle.disabled = !available;
  toggle.title = available ? `${visible ? 'Hide' : 'Show'} Floating Bar on this page (Alt+Shift+B)` : 'Floating Bar is unavailable on this page';
}
$('toggle-bar').onclick = async () => {
  $('toggle-bar').disabled = true;
  try {
    const res = await rpc({ type: 'toggleFloatingBar' });
    showFloatingBarState(res.visible);
    $('status').textContent = res.visible ? 'Floating Bar shown on page.' : 'Floating Bar hidden.';
    setTimeout(() => window.close(), 400);
  } catch (e) {
    $('status').textContent = e.message;
  } finally {
    $('toggle-bar').disabled = false;
  }
};
$('quick-capture').onclick = async () => {
  $('quick-capture').disabled = true;
  $('status').textContent = 'Capturing full page…';
  try { await rpc({ type: 'quickCapture' }); window.close(); }
  catch (e) { $('status').textContent = e.message; }
  finally { $('quick-capture').disabled = false; }
};
$('capture-post').onclick = async () => {
  $('capture-post').disabled = true;
  $('status').textContent = 'Detecting & capturing post…';
  try { await rpc({ type: 'extractPost' }); window.close(); }
  catch (e) { $('status').textContent = e.message; }
  finally { $('capture-post').disabled = false; }
};
$('open-branding').onclick = async () => {
  try { await rpc({ type: 'openStudio', module: 'branding' }); window.close(); }
  catch (e) { $('status').textContent = e.message; }
};
$('video-capture').onclick = () => {
  const target = busy ? $('progress') : $('settings');
  target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!busy) $('start').focus();
};

for (const id of ['start', 'end', 'length', 'filename', 'quality']) $(id).addEventListener('input', () => { updateDuration(); persist().catch(() => {}); });
for (const [id, value] of [['range-mode', 'range'], ['now-mode', 'now']]) $(id).onclick = () => { mode = value; updateDuration(); persist().catch(() => {}); };
for (const [id, target] of [['start-here', 'start'], ['end-here', 'end']]) $(id).onclick = async () => {
  try { $(target).value = format((await preview()).time); updateDuration(); await persist(); }
  catch (e) { $('status').textContent = e.message; }
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.state) showState(changes.state.newValue);
  if (changes.captureProgress) showCaptureProgress(changes.captureProgress.newValue);
  if (changes.studioTheme) {
    const next = changes.studioTheme.newValue;
    document.documentElement.dataset.theme = next === 'system' || DECUPAT_THEMES[next] ? next : 'elven-silver';
  }
});
async function poll() {
  if (polling) return; polling = true;
  try { showState(await rpc({ type: 'status' })); } catch (e) { $('status').textContent = e.message; } finally { polling = false; }
}
$('record').onclick = async () => {
  $('record').disabled = true;
  try {
    const start = mode === 'range' ? seconds($('start').value) : 0;
    const end = mode === 'range' ? seconds($('end').value) : 0;
    const duration = mode === 'now' ? seconds($('length').value) : end - start;
    if (duration <= 0 || duration > 3600) throw Error('Choose a duration between 1 second and 60 minutes.');
    await persist();
    await rpc({ type: 'start', tabId, mode, start, end, duration, filename: $('filename').value, quality: $('quality').value });
    await poll();
  } catch (e) { $('status').textContent = e.message; } finally { $('record').disabled = false; }
};
$('stop').onclick = async () => { try { await rpc({ type: 'stop' }); await poll(); } catch (e) { $('status').textContent = e.message; } };

(async () => {
  const { preferences: p, studioTheme, captureProgress } = await chrome.storage.local.get(['preferences', 'studioTheme', 'captureProgress']);
  document.documentElement.dataset.theme = studioTheme === 'system' || DECUPAT_THEMES[studioTheme] ? (studioTheme || 'elven-silver') : 'elven-silver';
  if (p) {
    mode = p.mode === 'now' ? 'now' : 'range';
    for (const key of ['start', 'end', 'length', 'filename']) if (typeof p[key] === 'string') $(key).value = p[key];
    if (['balanced', 'high', 'maximum'].includes(p.quality)) $('quality').value = p.quality;
  }
  updateDuration();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  try {
    const bar = await rpc({ type: 'floatingBarState' });
    showFloatingBarState(bar.visible, bar.available);
  } catch { showFloatingBarState(false, false); }
  showCaptureProgress(captureProgress);
  await poll();
  if (!busy) await preview().catch(e => { $('status').textContent = e.message; });
  setInterval(() => { if (busy) poll(); }, 1000);
})().catch(e => { $('status').textContent = e.message; });
