// DECUPAT V1.1 Local-First Storage (IndexedDB + chrome.storage.local + File System Handles)
const DB_NAME = 'decupat_studio_v1';
const DB_VERSION = 2;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('workspaces')) {
        db.createObjectStore('workspaces', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('items')) {
        const s = db.createObjectStore('items', { keyPath: 'id' });
        s.createIndex('workspaceId', 'workspaceId', { unique: false });
        s.createIndex('type', 'type', { unique: false });
      }
      if (!db.objectStoreNames.contains('projects')) {
        const s = db.createObjectStore('projects', { keyPath: 'id' });
        s.createIndex('workspaceId', 'workspaceId', { unique: false });
      }
      if (!db.objectStoreNames.contains('presets')) {
        const s = db.createObjectStore('presets', { keyPath: 'id' });
        s.createIndex('workspaceId', 'workspaceId', { unique: false });
      }
      if (!db.objectStoreNames.contains('tags')) {
        const s = db.createObjectStore('tags', { keyPath: 'id' });
        s.createIndex('workspaceId', 'workspaceId', { unique: false });
      }
      if (!db.objectStoreNames.contains('handles')) {
        db.createObjectStore('handles', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function dbTx(storeName, mode, fn) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const res = fn(store);
    tx.oncomplete = () => resolve(res?.result !== undefined ? res.result : res);
    tx.onerror = () => reject(tx.error);
  });
}

async function getAll(storeName) {
  return new Promise(async (resolve, reject) => {
    const db = await openDB();
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function getOne(storeName, id) {
  return new Promise(async (resolve, reject) => {
    const db = await openDB();
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function putOne(storeName, obj) {
  return dbTx(storeName, 'readwrite', s => s.put(obj));
}

async function deleteOne(storeName, id) {
  return dbTx(storeName, 'readwrite', s => s.delete(id));
}

async function sha256Text(str) {
  const buf = new TextEncoder().encode(str || '');
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Blob(blob) {
  if (!(blob instanceof Blob)) throw new TypeError('sha256Blob expects a Blob.');
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function defaultWorkspace() {
  return {
    id: 'ws-default',
    name: 'My Workspace',
    archived: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    branding: {
      clientName: 'DECUPAT',
      bgColor: '#FFFFFF',
      bgType: 'solid',
      bgColor2: '#E5E2E0',
      padding: 0,
      footerEnabled: true,
      footerColor: '#292F36',
      footerHeight: 270,
      footerHeights: {
        square: 240,
        portrait: 270,
        auto: 360,
        other: 360
      },
      footerImageDataUrl: '',
      footerImageFit: 'cover',
      logoDataUrl: '',
      logoPosition: 'bottom-center',
      logoWidthPct: 40,
      logoOpacity: 1
    },
    exportDefaults: {
      preset: 'ig-portrait',
      format: 'png',
      fileTemplate: '{client}_{platform}_{date}'
    }
  };
}

async function ensureInitialWorkspace() {
  const list = await getAll('workspaces');
  if (!list.length) {
    const ws = defaultWorkspace();
    await putOne('workspaces', ws);
    await chrome.storage.local.set({ activeWorkspaceId: ws.id });
    return [ws];
  }
  return list;
}

window.DecupatDB = {
  getAll,
  getOne,
  putOne,
  deleteOne,
  sha256Text,
  sha256Blob,
  defaultWorkspace,
  ensureInitialWorkspace
};
