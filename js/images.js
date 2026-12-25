// Pictures used by title cards and slideshows: kept in this browser (IndexedDB), decoded once and cached.
const DB = 've-img', ST = 'i';
const MAX_EDGE = 2560;
const uid = () => Math.random().toString(36).slice(2, 9);

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(ST, mode);
    const out = fn(tx.objectStore(ST));
    tx.oncomplete = () => res(out && out.result);
    tx.onerror = () => rej(tx.error);
  });
}
export const putImageBlob = (id, blob) => idb('readwrite', s => s.put(blob, id));
export const getImageBlob = id => idb('readonly', s => s.get(id));
export const extOfBlob = b => ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[b.type] || 'jpg');

export const images = new Map(); // id -> { src: ImageBitmap, w, h }

async function decode(blob) {
  const bmp = await createImageBitmap(blob);
  return { src: bmp, w: bmp.width, h: bmp.height };
}

// Add a picture file: shrink very large photos, keep it, return its id.
export async function importImageFile(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) { throw new Error(`This browser cannot read “${file.name}”. Use a JPG, PNG or WebP picture (iPhone HEIC pictures need converting first).`); }
  let blob = file;
  if (Math.max(bmp.width, bmp.height) > MAX_EDGE || !/^image\/(jpeg|png|webp)$/.test(file.type)) {
    const k = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    blob = await new Promise(r => c.toBlob(r, file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.92));
    bmp.close();
    bmp = await createImageBitmap(blob);
  }
  const id = uid();
  try { await putImageBlob(id, blob); } catch (e) { /* kept in memory only for now */ }
  images.set(id, { src: bmp, w: bmp.width, h: bmp.height });
  return { id, name: file.name.replace(/\.[^.]+$/, '') };
}

// Make sure a picture is decoded and cached (after a reload it is read from the browser store).
export async function ensureImage(id) {
  if (images.has(id)) return images.get(id);
  try {
    const b = await getImageBlob(id);
    if (!b) return null;
    const e = await decode(b);
    images.set(id, e);
    return e;
  } catch (e) { return null; }
}
