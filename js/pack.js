// Backups and whole-project packages (.zip), plus the small browser store for the step history.
import { ZipWriter, memorySink, readZip, zipEntryBlob, zipEntryText } from './zip.js';
import { getBlob, putBlob } from './audioui.js';
import { getImageBlob, putImageBlob, extOfBlob } from './images.js';

const APP = 'lecture-video-editor';
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', wav: 'audio/wav', m4a: 'audio/mp4', mp3: 'audio/mpeg', webm: 'audio/webm' };
const mimeOf = name => MIME[(name.split('.').pop() || '').toLowerCase()] || '';
// pictures used by cards: find their ids in any saved text (projects, history) and fetch them
const imgIdsIn = text => { const ids = new Set(); for (const m of String(text).matchAll(/imgId\\*"\s*:\s*\\*"([A-Za-z0-9]+)/g)) ids.add(m[1]); return ids; };
async function collectImages(ids) {
  const list = [], blobs = [];
  for (const id of ids) {
    const b = await getImageBlob(id).catch(() => null);
    if (b) { list.push({ id, ext: extOfBlob(b), file: `images/${id}.${extOfBlob(b)}` }); blobs.push(b); }
  }
  return { list, blobs };
}
const safe = n => n.replace(/[\\/:*?"<>|]/g, '_');

// ---- the step history is kept per video, in this browser (IndexedDB) ----
function hdb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('ve-hist', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('h');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
export async function histGet(key) {
  try {
    const d = await hdb();
    return await new Promise((res, rej) => { const q = d.transaction('h').objectStore('h').get(key); q.onsuccess = () => res(q.result || null); q.onerror = () => rej(q.error); });
  } catch (e) { return null; }
}
export async function histPut(key, val) {
  try {
    const d = await hdb();
    await new Promise((res, rej) => { const tx = d.transaction('h', 'readwrite'); tx.objectStore('h').put(val, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  } catch (e) { /* history is a convenience: ignore */ }
}

// Where to write the zip: a file the person chooses (best for big files), or memory.
async function chooseSink(suggestedName) {
  if (window.showSaveFilePicker) {
    try {
      const h = await window.showSaveFilePicker({ suggestedName, types: [{ description: 'Zip file', accept: { 'application/zip': ['.zip'] } }] });
      const w = await h.createWritable();
      return { sink: w, memory: false, abort: () => w.abort().catch(() => {}) };
    } catch (e) { if (e && e.name === 'AbortError') return null; }
  }
  return { sink: memorySink(), memory: true, abort: () => {} };
}

export function createPack(api) {
  const { state, P, PROJ_PREFIX } = api;
  let cancel = null, pending = null;

  const projectKeyOf = m => `${PROJ_PREFIX}${m.name}|${m.size}|${m.lastModified}`;

  async function mergeWatermarks(list) {
    const ids = new Set(state.library.map(w => w.id));
    let n = 0;
    (list || []).forEach(w => { if (!ids.has(w.id)) { state.library.push(w); n++; } });
    if (n) { api.saveLibrary(); api.refreshWmSelect(); }
    return n;
  }

  // ---------- backup: watermarks + settings of all projects + added voices (no videos) ----------
  async function saveBackup() {
    const picked = await chooseSink('video-editor-backup.zip');
    if (!picked) return;
    try {
      const projects = {}, audioMeta = new Map();
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k.startsWith(PROJ_PREFIX)) continue;
        try {
          const p = JSON.parse(localStorage.getItem(k));
          projects[k] = p;
          ((p.audio && p.audio.clips) || []).forEach(c => audioMeta.set(c.id, c.ext || 'webm'));
        } catch (e) { /* skip a damaged entry */ }
      }
      const imgIds = new Set();
      Object.values(projects).forEach(p => imgIdsIn(JSON.stringify(p)).forEach(i => imgIds.add(i)));
      const { list: imageList, blobs: imageBlobs } = await collectImages(imgIds);
      const zw = new ZipWriter(picked.sink);
      const audio = [], blobs = [];
      for (const [id, ext] of audioMeta) {
        const b = await getBlob(id).catch(() => null);
        if (b) { audio.push({ id, ext, file: `audio/${id}.${ext}` }); blobs.push(b); }
      }
      await zw.addText('backup.json', JSON.stringify({ app: APP, kind: 'backup', version: 2, saved: new Date().toISOString(), watermarks: state.library, projects, audio, images: imageList }));
      for (let i = 0; i < audio.length; i++) await zw.addBlob(audio[i].file, blobs[i]);
      for (let i = 0; i < imageList.length; i++) await zw.addBlob(imageList[i].file, imageBlobs[i]);
      await zw.finish();
      if (picked.memory) api.download(picked.sink.blob(), 'video-editor-backup.zip');
      api.notify(`Backup saved: ${Object.keys(projects).length} project(s), ${state.library.length} watermark(s), ${audio.length} added voice(s), ${imageList.length} picture(s).`, 'ok');
    } catch (e) { picked.abort(); api.notify('Could not save the backup: ' + (e && e.message ? e.message : e), 'warn'); console.error(e); }
  }

  async function restoreBackupZip(file, byName) {
    const m = JSON.parse(await zipEntryText(file, byName['backup.json']));
    const w = await mergeWatermarks(m.watermarks);
    let np = 0, na = 0;
    for (const [k, v] of Object.entries(m.projects || {})) {
      if (k.startsWith(PROJ_PREFIX) && !localStorage.getItem(k)) { localStorage.setItem(k, JSON.stringify(v)); np++; }
    }
    for (const a of m.audio || []) {
      const e = byName[a.file];
      if (!e) continue;
      if (await getBlob(a.id).catch(() => null)) continue;
      await putBlob(a.id, await zipEntryBlob(file, e, mimeOf(a.file)));
      na++;
    }
    for (const a of m.images || []) {
      const e = byName[a.file];
      if (!e || await getImageBlob(a.id).catch(() => null)) continue;
      await putImageBlob(a.id, await zipEntryBlob(file, e, mimeOf('x.' + a.ext)));
    }
    return `Backup loaded: ${w} watermark(s), ${np} project(s), ${na} voice(s) added. Project settings come back when you open the same video file again.`;
  }

  // One entry point for "Load backup": understands the new .zip, an older .json, and a project package.
  async function restoreAny(file) {
    try {
      if (/\.zip$/i.test(file.name)) {
        const entries = await readZip(file), byName = Object.fromEntries(entries.map(e => [e.name, e]));
        if (byName['project.json']) { await importPackage(file, entries); return; }
        if (!byName['backup.json']) throw new Error('not a backup');
        api.notify(await restoreBackupZip(file, byName), 'ok');
      } else {
        const d = JSON.parse(await file.text());
        if (d.app !== APP) throw new Error('not a backup');
        await mergeWatermarks(d.watermarks);
        Object.entries(d.projects || {}).forEach(([k, v]) => { if (k.startsWith(PROJ_PREFIX) && !localStorage.getItem(k)) localStorage.setItem(k, JSON.stringify(v)); });
        api.notify('Backup loaded. Watermarks were added; project settings come back when you open the same video file again.', 'ok');
      }
    } catch (e) { api.notify('That does not look like a backup file from this editor. ' + (e && e.message ? e.message : ''), 'warn'); console.error(e); }
  }

  // ---------- project package: everything needed to carry on, in one zip ----------
  async function savePackage(withVideos = true) {
    if (state.exporting || cancel) return;
    if (!state.file) { api.pkgMessage('err', 'Open a video first.'); return; }
    const p = P();
    const usedIds = new Set(p.clips.map(c => c.src));
    usedIds.add('s0');
    (p.overlays || []).forEach(o => { if (o.type === 'pip') usedIds.add(o.src); });
    const miss = withVideos ? p.sources.filter(x => usedIds.has(x.id) && !state.sources.has(x.id)) : [];
    if (miss.length) { api.pkgMessage('err', `These videos are not open yet: ${miss.map(m => '“' + m.name + '”').join(', ')}. Use “Open it again” under the timeline, then save.`); return; }
    const vids = p.sources.filter(x => usedIds.has(x.id));
    const base = (state.file.name || 'project').replace(/\.[^.]+$/, '');
    const picked = await chooseSink(base + (withVideos ? '_project.zip' : '_edits.zip'));
    if (!picked) return;

    const audio = [], ablobs = [];
    for (const c of p.audio.clips) {
      const b = await getBlob(c.id).catch(() => null);
      if (b) { audio.push({ id: c.id, ext: c.ext || 'webm', file: `audio/${c.id}.${c.ext || 'webm'}` }); ablobs.push(b); }
    }
    const histForSave = api.histForSave();
    const imgIds = imgIdsIn(JSON.stringify(p) + JSON.stringify(histForSave));
    const { list: imageList, blobs: iblobs } = await collectImages(imgIds);
    const total = iblobs.reduce((a, b) => a + b.size, 0) + (withVideos ? vids.reduce((a, v) => a + state.sources.get(v.id).file.size, 0) : 0) + ablobs.reduce((a, b) => a + b.size, 0);
    if (picked.memory && total > 1.5 * 1024 ** 3 && !confirm(`This package is about ${(total / 1024 ** 3).toFixed(1)} GB and would be built in memory, which may fail. Continue anyway?`)) { return; }

    const manifest = {
      app: APP, kind: 'package', version: 2, light: !withVideos, virtual: !!state.virtual, saved: new Date().toISOString(),
      main: { name: state.file.name, size: state.file.size, lastModified: state.file.lastModified },
      watermarks: state.library, project: p,
      videos: vids.map(v => ({ id: v.id, name: v.name, size: v.size, lastModified: v.lastModified, file: withVideos ? `videos/${v.id}_${safe(v.name)}` : null })),
      audio, images: imageList, history: histForSave,
    };
    cancel = { flag: false };
    api.pkgBusy(true);
    let done = 0;
    const tick = n => {
      if (cancel.flag) throw new DOMException('Cancelled', 'AbortError');
      done += n;
      api.pkgProgress(done / Math.max(1, total), `${Math.round(done / total * 100)}% · ${(done / 1048576).toFixed(0)} of ${(total / 1048576).toFixed(0)} MB`);
    };
    try {
      const zw = new ZipWriter(picked.sink);
      await zw.addText('project.json', JSON.stringify(manifest));
      for (let i = 0; i < audio.length; i++) await zw.addBlob(audio[i].file, ablobs[i], tick);
      for (let i = 0; i < imageList.length; i++) await zw.addBlob(imageList[i].file, iblobs[i], tick);
      if (withVideos) for (const v of manifest.videos) await zw.addBlob(v.file, state.sources.get(v.id).file, tick);
      await zw.finish();
      if (picked.memory) api.download(picked.sink.blob(), base + (withVideos ? '_project.zip' : '_edits.zip'));
      api.pkgMessage('ok', (withVideos ? `Saved the project with ${manifest.videos.length} video(s)` : `Saved your edits (no videos). When you open this file you will be asked to choose these videos again: ${manifest.videos.map(v => '“' + v.name + '”').join(', ')}`) + `, ${audio.length} added voice(s), ${manifest.history ? manifest.history.items.length : 0} steps. ` + (picked.memory ? 'Your browser downloaded the file.' : 'Saved where you chose.'));
    } catch (e) {
      picked.abort();
      if (e && e.name === 'AbortError') api.pkgMessage('err', 'Cancelled. No file was kept.');
      else { api.pkgMessage('err', 'Could not save the project: ' + (e && e.message ? e.message : e)); console.error(e); }
    } finally { cancel = null; api.pkgBusy(false); }
  }
  function cancelPackage() { if (cancel) cancel.flag = true; }

  async function importPackage(file, entriesIn) {
    const entries = entriesIn || await readZip(file);
    const byName = Object.fromEntries(entries.map(e => [e.name, e]));
    if (!byName['project.json']) throw new Error('not a project package');
    const m = JSON.parse(await zipEntryText(file, byName['project.json']));
    if (m.app !== APP || m.kind !== 'package' || !m.main || !m.project) throw new Error('not a project package');
    if (m.light || (m.videos || []).some(v => !v.file)) {
      pending = { m, file, byName };
      if (m.virtual && !(m.videos || []).length) { await finishWithVideos([]); return; }
      api.pkgNeedVideos((m.videos || []).map(v => v.name));
      return;
    }
    const key = projectKeyOf(m.main);
    if (localStorage.getItem(key) && !confirm('This computer already has saved edits for this video. Replace them with the ones from the package?')) return;
    api.pkgBusy(true);
    try {
      api.pkgProgress(0.05, 'Reading the package…');
      await mergeWatermarks(m.watermarks);
      for (const a of m.audio || []) {
        const e = byName[a.file];
        if (e) await putBlob(a.id, await zipEntryBlob(file, e, mimeOf(a.file)));
      }
      for (const a of m.images || []) {
        const e = byName[a.file];
        if (e) await putImageBlob(a.id, await zipEntryBlob(file, e, mimeOf('x.' + a.ext)));
      }
      localStorage.setItem(key, JSON.stringify(m.project));
      if (m.history) await histPut(key, m.history);
      const fileOf = async v => {
        const e = byName[v.file];
        if (!e) throw new Error(`The package is missing “${v.name}”.`);
        return new File([await zipEntryBlob(file, e)], v.name, { type: mimeOf(v.name), lastModified: v.lastModified });
      };
      const mainV = (m.videos || []).find(v => v.id === 's0');
      if (!mainV && !m.virtual) throw new Error('The package has no main video.');
      api.pkgProgress(0.3, 'Opening the project…');
      if (m.virtual) await api.openFile(new File([], m.main.name, { lastModified: m.main.lastModified }), true);
      else await api.openFile(await fileOf(mainV));
      const others = (m.videos || []).filter(v => v.id !== 's0');
      for (let i = 0; i < others.length; i++) {
        api.pkgProgress(0.5 + 0.5 * i / others.length, `Opening “${others[i].name}”…`);
        await api.reattach({ id: others[i].id, name: others[i].name }, await fileOf(others[i]));
      }
      api.pkgMessage('ok', `Opened the project: ${(m.videos || []).length} video(s), ${(m.audio || []).length} added voice(s). Keep this zip file: opening it again brings everything back.`);
    } catch (e) { api.pkgMessage('err', 'Could not open the package: ' + (e && e.message ? e.message : e)); console.error(e); }
    finally { api.pkgBusy(false); }
  }

  // The edits file was opened; now the person has chosen the videos (all at once). Match them by name.
  async function finishWithVideos(files) {
    if (!pending) return;
    const { m, file, byName } = pending;
    const list = [...files];
    const take = name => {
      const i = list.findIndex(f => f.name.toLowerCase() === name.toLowerCase());
      return i >= 0 ? list.splice(i, 1)[0] : null;
    };
    const mainV = (m.videos || []).find(v => v.id === 's0');
    const mainF = mainV ? take(mainV.name) : null;
    if (!mainF && !m.virtual) { api.pkgMessage('err', `Please include the main video “${mainV ? mainV.name : ''}” in your selection (you can select all the videos at once).`); return; }
    if (!m.virtual && mainV.size && mainF.size !== mainV.size && !confirm(`“${mainF.name}” is a different size from the one you edited with. If it is a different version, the cuts may not line up. Use it anyway?`)) return;
    const key = m.virtual ? projectKeyOf(m.main) : `${PROJ_PREFIX}${mainF.name}|${mainF.size}|${mainF.lastModified}`;
    if (localStorage.getItem(key) && !confirm('This computer already has saved edits for this video. Replace them with the ones from the file?')) return;
    pending = null;
    api.pkgBusy(true);
    try {
      await mergeWatermarks(m.watermarks);
      for (const a of m.audio || []) {
        const e = byName[a.file];
        if (e) await putBlob(a.id, await zipEntryBlob(file, e, mimeOf(a.file)));
      }
      for (const a of m.images || []) {
        const e = byName[a.file];
        if (e) await putImageBlob(a.id, await zipEntryBlob(file, e, mimeOf('x.' + a.ext)));
      }
      localStorage.setItem(key, JSON.stringify(m.project));
      if (m.history) await histPut(key, m.history);
      api.pkgProgress(0.4, 'Opening the project…');
      if (m.virtual) await api.openFile(new File([], m.main.name, { lastModified: m.main.lastModified }), true);
      else await api.openFile(mainF);
      const notFound = [];
      for (const v of (m.videos || []).filter(x => x.id !== 's0')) {
        const f = take(v.name);
        if (f) await api.reattach({ id: v.id, name: v.name }, f); else notFound.push(v.name);
      }
      api.pkgMessage(notFound.length ? 'err' : 'ok', notFound.length
        ? `Opened your edits. These videos were not in your selection, so they show as black until you use “Open it again” under the timeline: ${notFound.map(n => '“' + n + '”').join(', ')}.`
        : 'Opened your edits. Everything is back as you left it.');
    } catch (e) { api.pkgMessage('err', 'Could not open the edits: ' + (e && e.message ? e.message : e)); console.error(e); }
    finally { api.pkgBusy(false); }
  }

  return { finishWithVideos, saveBackup, restoreAny, savePackage, cancelPackage, importPackage };
}
