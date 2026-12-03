// Watermarks are rendered locally and do not alter the original image.
let watermarkImage = null;
let watermarkSource = null;
let watermarkImageData = '';
let watermarkName = '';
let watermarkSaveTimer = null;
let watermarkSaveQueue = Promise.resolve();
let pendingWatermarkRecord = null;
let watermarkWorkspaceGeneration = 0;
let watermarkLegacyCaptureEnabled = false;
let watermarkLayers = [];
let activeWatermarkLayer = 0;
const wm = id => document.getElementById(id);
const watermarkFieldDefaults = {
  'wm-type': 'image', 'wm-text': '', 'wm-color': '#ffffff', 'wm-layout': 'single',
  'wm-position': 'bottom-right', 'wm-opacity': '45', 'wm-size': '25',
  'wm-rotation': '0', 'wm-spacing': '40', 'wm-blend': 'source-over'
};

function snapshotWatermarkLayer() {
  return {
    name: wm('wm-layer-name').value.trim() || `Watermark ${activeWatermarkLayer + 1}`,
    visible: wm('wm-layer-visible').checked,
    fields: Object.fromEntries(Object.keys(watermarkFieldDefaults).map(id => [id, wm(id).value])),
    imageData: watermarkImageData, imageName: watermarkName, image: watermarkImage
  };
}
function rememberActiveWatermarkLayer() {
  watermarkLayers[activeWatermarkLayer] = snapshotWatermarkLayer();
}
function refreshWatermarkLayers() {
  const select = wm('wm-layers');
  select.replaceChildren();
  watermarkLayers.forEach((layer, index) => {
    const option = document.createElement('option');
    option.value = String(index); option.textContent = `${layer.visible ? '' : '○ '}${layer.name}`;
    select.append(option);
  });
  select.value = String(activeWatermarkLayer);
}
function loadWatermarkLayer(index) {
  activeWatermarkLayer = index;
  const layer = watermarkLayers[index];
  if (!layer) return;
  wm('wm-layer-name').value = layer.name;
  wm('wm-layer-visible').checked = layer.visible !== false;
  for (const [id, fallback] of Object.entries(watermarkFieldDefaults)) wm(id).value = layer.fields?.[id] ?? fallback;
  watermarkImage = layer.image || null;
  watermarkImageData = layer.imageData || '';
  watermarkName = layer.imageName || '';
  wm('wm-file-name').textContent = watermarkName || 'Upload a logo or signature.';
  refreshWatermarkLayers();
}
function getWatermarkComposition() {
  rememberActiveWatermarkLayer();
  return { layers: watermarkLayers.filter(layer => layer.visible !== false).map(layer => ({
    image: layer.image, type: layer.fields['wm-type'], text: layer.fields['wm-text'].trim(),
    color: layer.fields['wm-color'], layout: layer.fields['wm-layout'], position: layer.fields['wm-position'],
    opacity: Number(layer.fields['wm-opacity']) / 100, size: Number(layer.fields['wm-size']) / 100,
    rotation: Number(layer.fields['wm-rotation']) * Math.PI / 180, spacing: Number(layer.fields['wm-spacing']) / 100,
    blend: layer.fields['wm-blend'] || 'source-over'
  })) };
}

function queueWatermarkSave() {
  if (!activeWorkspace?.id) return;
  clearTimeout(watermarkSaveTimer);
  const workspaceId = activeWorkspace.id;
  rememberActiveWatermarkLayer();
  const record = {
    id: `watermark-default:${workspaceId}`, workspaceId, kind: 'watermark',
    fields: Object.fromEntries(Object.keys(watermarkFieldDefaults).map(id => [id, wm(id).value])),
    enabled: watermarkLegacyCaptureEnabled,
    imageData: watermarkImageData, imageName: watermarkName,
    layers: watermarkLayers.map(({ image, ...layer }) => layer), activeLayer: activeWatermarkLayer
  };
  pendingWatermarkRecord = record;
  watermarkSaveTimer = setTimeout(flushWatermarkSave, 250);
}

function flushWatermarkSave() {
  clearTimeout(watermarkSaveTimer);
  const record = pendingWatermarkRecord;
  pendingWatermarkRecord = null;
  if (!record) return watermarkSaveQueue;
  watermarkSaveQueue = watermarkSaveQueue.catch(() => {}).then(() => DecupatDB.putOne('presets', record));
  watermarkSaveQueue.catch(error => { console.error('Watermark preset save failed', error); showToast('Could not save watermark settings to this workspace.'); });
  return watermarkSaveQueue;
}

async function restoreWatermarkForWorkspace(workspace) {
  const generation = ++watermarkWorkspaceGeneration;
  if (!workspace?.id) return;
  const saved = await DecupatDB.getOne('presets', `watermark-default:${workspace.id}`);
  const storedLayers = saved?.layers?.length ? saved.layers : [{
    name: 'Watermark 1', visible: true, fields: saved?.fields || {},
    imageData: saved?.imageData || '', imageName: saved?.imageName || ''
  }];
  const layers = await Promise.all(storedLayers.map(async layer => {
    let image = null;
    if (layer.imageData) try { image = await loadImg(layer.imageData); }
    catch (error) { console.warn('Watermark image could not be restored', error); }
    return { ...layer, image };
  }));
  if (generation !== watermarkWorkspaceGeneration || activeWorkspace?.id !== workspace.id) return;
  watermarkLayers = layers;
  loadWatermarkLayer(Math.min(layers.length - 1, Math.max(0, Number(saved?.activeLayer) || 0)));
  watermarkLegacyCaptureEnabled = !!saved?.enabled;
}

function getWatermarkOptions() {
  return {
    image: watermarkImage, type: wm('wm-type').value,
    text: wm('wm-text').value.trim(), color: wm('wm-color').value,
    layout: wm('wm-layout').value, position: wm('wm-position').value,
    opacity: Number(wm('wm-opacity').value) / 100,
    size: Number(wm('wm-size').value) / 100,
    rotation: Number(wm('wm-rotation').value) * Math.PI / 180,
    spacing: Number(wm('wm-spacing').value) / 100
  };
}

function drawWatermarkOverlay(ctx, width, height, options) {
  if (options?.layers) { options.layers.forEach(layer => drawWatermarkOverlay(ctx, width, height, layer)); return; }
  if (!options || (options.type === 'image' && !options.image) || (options.type === 'text' && !options.text)) return;
  const image = options.image;
  ctx.save();
  ctx.beginPath(); ctx.rect(0, 0, width, height); ctx.clip();
  ctx.globalAlpha = Math.max(0, Math.min(1, options.opacity));
  const blend = ['source-over', 'multiply', 'screen', 'overlay', 'soft-light', 'difference'].includes(options.blend) ? options.blend : 'source-over';
  ctx.globalCompositeOperation = blend;
  const markWidth = Math.max(1, width * options.size);
  let markHeight;
  let fontSize;
  if (options.type === 'image') markHeight = markWidth * image.naturalHeight / image.naturalWidth;
  else {
    ctx.font = '600 100px system-ui, sans-serif';
    const measured = Math.max(1, ctx.measureText(options.text).width);
    fontSize = Math.min(height * .5, markWidth * 100 / measured);
    ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
    markHeight = fontSize * 1.15;
  }
  const paint = (x, y) => {
    ctx.save(); ctx.translate(x, y); ctx.rotate(options.rotation);
    if (options.type === 'image') ctx.drawImage(image, -markWidth / 2, -markHeight / 2, markWidth, markHeight);
    else { ctx.fillStyle = options.color; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(options.text, 0, 0); }
    ctx.restore();
  };
  if (options.layout === 'repeat') {
    const gap = Math.max(width * .02, markWidth * options.spacing);
    const stepX = Math.max(width / 20, markWidth + gap);
    const stepY = Math.max(height / 30, markHeight + gap);
    for (let y = stepY / 2; y < height; y += stepY) {
      for (let x = stepX / 2; x < width; x += stepX) paint(x, y);
    }
  } else {
    const margin = Math.min(width, height) * .04;
    const halfW = Math.abs(Math.cos(options.rotation)) * markWidth / 2 + Math.abs(Math.sin(options.rotation)) * markHeight / 2;
    const halfH = Math.abs(Math.sin(options.rotation)) * markWidth / 2 + Math.abs(Math.cos(options.rotation)) * markHeight / 2;
    const p = options.position;
    const x = p.includes('left') ? margin + halfW : p.includes('right') ? width - margin - halfW : width / 2;
    const y = p.startsWith('top') ? margin + halfH : p.startsWith('bottom') ? height - margin - halfH : height / 2;
    paint(x, y);
  }
  ctx.restore();
}

function watermarkEncode(canvas, type) {
  const mime = type === 'jpg' ? 'image/jpeg' : type === 'webp' ? 'image/webp' : 'image/png';
  let output = canvas;
  if (type === 'jpg') {
    output = document.createElement('canvas'); output.width = canvas.width; output.height = canvas.height;
    const context = output.getContext('2d');
    if (!context) return Promise.reject(new Error('Could not prepare the JPEG image.'));
    context.fillStyle = '#fff'; context.fillRect(0, 0, output.width, output.height); context.drawImage(canvas, 0, 0);
  }
  return new Promise((resolve, reject) => output.toBlob(blob => {
    if (!blob) return reject(new Error('Browser could not encode this image.'));
    if (blob.type && blob.type !== mime) return reject(new Error('This image format is not supported by the browser.'));
    resolve(blob);
  }, mime, .95));
}

function renderWatermarkPreview() {
  const canvas = wm('wm-canvas');
  const source = watermarkSource;
  const ctx = canvas.getContext('2d');
  if (!source) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    wm('wm-empty').hidden = false;
    wm('wm-dimensions').textContent = 'No image loaded';
    return;
  }
  canvas.width = source.naturalWidth; canvas.height = source.naturalHeight;
  ctx.drawImage(source, 0, 0);
  drawWatermarkOverlay(ctx, canvas.width, canvas.height, getWatermarkComposition());
  wm('wm-empty').hidden = true;
  wm('wm-dimensions').textContent = `${canvas.width} × ${canvas.height}`;
}

async function watermarkReadImage(file) {
  if (!file || !/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) throw Error('Choose a PNG, JPG, WebP or SVG image.');
  const url = URL.createObjectURL(file);
  try { return await loadImg(url); } finally { URL.revokeObjectURL(url); }
}

document.addEventListener('DOMContentLoaded', () => {
  const redraw = () => { renderWatermarkPreview(); queueWatermarkSave(); };
  for (const id of ['wm-type', 'wm-text', 'wm-color', 'wm-layout', 'wm-position', 'wm-opacity', 'wm-size', 'wm-rotation', 'wm-spacing', 'wm-blend']) {
    wm(id).addEventListener('input', redraw);
  }
  for (const id of ['wm-layer-name', 'wm-layer-visible']) wm(id).addEventListener('input', () => { redraw(); refreshWatermarkLayers(); });
  wm('wm-layers').onchange = event => {
    rememberActiveWatermarkLayer();
    loadWatermarkLayer(Number(event.target.value));
    redraw();
  };
  wm('wm-layer-add').onclick = () => {
    rememberActiveWatermarkLayer();
    watermarkLayers.push({ name: `Watermark ${watermarkLayers.length + 1}`, visible: true, fields: { ...watermarkFieldDefaults }, imageData: '', imageName: '', image: null });
    loadWatermarkLayer(watermarkLayers.length - 1); redraw();
  };
  wm('wm-layer-duplicate').onclick = () => {
    rememberActiveWatermarkLayer();
    const original = watermarkLayers[activeWatermarkLayer];
    watermarkLayers.splice(activeWatermarkLayer + 1, 0, { ...original, name: `${original.name} copy`, fields: { ...original.fields } });
    loadWatermarkLayer(activeWatermarkLayer + 1); redraw();
  };
  wm('wm-layer-delete').onclick = () => {
    if (watermarkLayers.length <= 1) return showToast('Keep at least one layer.');
    watermarkLayers.splice(activeWatermarkLayer, 1);
    loadWatermarkLayer(Math.min(activeWatermarkLayer, watermarkLayers.length - 1)); redraw();
  };
  const moveLayer = direction => {
    rememberActiveWatermarkLayer();
    const next = activeWatermarkLayer + direction;
    if (next < 0 || next >= watermarkLayers.length) return;
    [watermarkLayers[activeWatermarkLayer], watermarkLayers[next]] = [watermarkLayers[next], watermarkLayers[activeWatermarkLayer]];
    loadWatermarkLayer(next); redraw();
  };
  wm('wm-layer-up').onclick = () => moveLayer(-1);
  wm('wm-layer-down').onclick = () => moveLayer(1);
  wm('wm-upload').addEventListener('change', async event => {
    const file = event.target.files?.[0]; if (!file) return;
    try {
      const workspaceId = activeWorkspace?.id;
      const image = await watermarkReadImage(file);
      const raster = document.createElement('canvas');
      raster.width = image.naturalWidth; raster.height = image.naturalHeight;
      raster.getContext('2d').drawImage(image, 0, 0);
      const imageData = raster.toDataURL('image/png');
      if (activeWorkspace?.id !== workspaceId) throw Error('Workspace changed while loading the watermark. Please try again.');
      watermarkImage = image; watermarkImageData = imageData; watermarkName = file.name;
      wm('wm-file-name').textContent = file.name; wm('wm-type').value = 'image'; redraw();
    }
    catch (error) { showToast(error.message); }
    event.target.value = '';
  });
  wm('wm-clear').onclick = () => { watermarkImage = null; watermarkImageData = ''; watermarkName = ''; wm('wm-file-name').textContent = 'Upload a logo or signature.'; redraw(); };
  const loadSource = async file => {
    try { watermarkSource = await watermarkReadImage(file); renderWatermarkPreview(); }
    catch (error) { showToast(error.message); }
  };
  wm('wm-source').onchange = event => { if (event.target.files?.[0]) loadSource(event.target.files[0]); event.target.value = ''; };
  wm('wm-use-capture').onclick = () => { if (!currentImage) return showToast('Capture an image first.'); watermarkSource = currentImage; renderWatermarkPreview(); };
  const drop = wm('wm-drop-zone');
  drop.addEventListener('dragover', event => event.preventDefault());
  drop.addEventListener('drop', event => { event.preventDefault(); if (event.dataTransfer.files[0]) loadSource(event.dataTransfer.files[0]); });
  const exportImage = async type => {
    if (!watermarkSource) return showToast('Upload an image or use a capture first.');
    renderWatermarkPreview();
    const canvas = wm('wm-canvas');
    const blob = await watermarkEncode(canvas, type);
    const filename = `DECUPAT-watermark.${type}`;
    if (!(await writeToSaveFolder([activeWorkspace?.name || 'My Workspace', 'screenshots'], filename, blob, true))) {
      const link = document.createElement('a'), url = URL.createObjectURL(blob);
      link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    showToast('Watermarked image exported.');
  };
  wm('wm-export-png').onclick = () => exportImage('png').catch(error => showToast(error.message || 'Export failed.'));
  wm('wm-export-jpg').onclick = () => exportImage('jpg').catch(error => showToast(error.message || 'Export failed.'));
  wm('wm-export-webp').onclick = () => exportImage('webp').catch(error => showToast(error.message || 'Export failed.'));
  let batchCancelled = false;
  wm('wm-batch-cancel').onclick = () => { batchCancelled = true; wm('wm-batch-status').textContent = 'Cancelling…'; };
  wm('wm-batch-export').onclick = async () => {
    const files = [...wm('wm-batch-files').files];
    if (!files.length) return showToast('Select images for batch export.');
    if (typeof JSZip === 'undefined') return showToast('ZIP exporter is unavailable.');
    const options = getWatermarkComposition();
    if (!options.layers.some(layer => layer.type === 'image' ? layer.image : layer.text)) return showToast('Add a visible watermark first.');
    const type = ['jpg', 'webp'].includes(wm('wm-batch-format').value) ? wm('wm-batch-format').value : 'png';
    const button = wm('wm-batch-export'), cancel = wm('wm-batch-cancel');
    const progress = wm('wm-batch-progress'), status = wm('wm-batch-status');
    const failures = [];
    let completed = 0;
    batchCancelled = false; button.disabled = true; cancel.hidden = false; progress.hidden = false; progress.value = 0;
    try {
      const zip = new JSZip();
      for (let i = 0; i < files.length; i++) {
        if (batchCancelled) break;
        const file = files[i];
        status.textContent = `Processing ${i + 1} / ${files.length}: ${file.name}`;
        await new Promise(resolve => setTimeout(resolve, 0));
        try {
          const image = await watermarkReadImage(file);
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
          const context = canvas.getContext('2d');
          if (!context || !canvas.width || !canvas.height) throw Error('Image could not be decoded.');
          if (type === 'jpg') { context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.width, canvas.height); }
          context.drawImage(image, 0, 0);
          drawWatermarkOverlay(context, canvas.width, canvas.height, options);
          const blob = await watermarkEncode(canvas, type);
          const name = (file.name.replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').slice(0, 100) || 'image');
          zip.file(`${String(i + 1).padStart(3, '0')}-${name}.${type}`, blob);
          completed++;
          canvas.width = 1; canvas.height = 1;
        } catch (error) { failures.push(`${file.name}: ${error.message || error}`); }
        progress.value = Math.round((i + 1) / files.length * 80);
      }
      if (batchCancelled) { status.textContent = 'Batch cancelled. No ZIP was saved.'; return; }
      if (!completed) throw Error('None of the selected images could be processed. ' + failures.join(' · '));
      if (failures.length) zip.file('errors.txt', failures.join('\n'));
      status.textContent = 'Packing ZIP…';
      const blob = await zip.generateAsync({ type: 'blob' }, info => { progress.value = 80 + Math.round(info.percent * .2); });
      if (batchCancelled) { status.textContent = 'Batch cancelled. No ZIP was saved.'; return; }
      const filename = 'DECUPAT-watermarks.zip';
      if (!(await writeToSaveFolder([activeWorkspace?.name || 'My Workspace', 'exports'], filename, blob, true))) {
        const link = document.createElement('a'), url = URL.createObjectURL(blob);
        link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      progress.value = 100;
      status.textContent = `Exported ${completed} of ${files.length} images.${failures.length ? ` ${failures.length} failed; see errors.txt in the ZIP.` : ''}`;
      showToast('Batch ZIP exported.');
    } catch (error) { status.textContent = `Batch failed: ${error.message || error}`; showToast('Batch export failed.'); }
    finally { button.disabled = false; cancel.hidden = true; }
  };
});
