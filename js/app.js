import { PRESETS, FONTS, outputSize, renderFrame } from './render.js';
import { keepSegments, keptDuration } from './timeline.js';
import * as K from './clips.js';
import { TimelinePlayer } from './player.js';
import { cuesFromText, fmtTime, parseTime, toSRT, parseSRT } from './captions.js';
import { probeAny, exportVideo } from './export.js';
import { createAudioUI, wetFor } from './audioui.js';
import { createPack, histGet, histPut } from './pack.js';
import { drawCard, newCard } from './cards.js';
import { images, importImageFile, ensureImage } from './images.js';
import * as OV from './overlays.js';
import * as M from './marks.js';
import * as TR from './trans.js';
import * as G from './groups.js';
import { bindGuide, bindPanelToggle } from './guide.js';
import { prepareOverlays, audioChannels, exportAudioOnly, pickAudioCodec, SR } from './audio.js';

const $ = id => document.getElementById(id);
const canvas = $('preview'), ctx = canvas.getContext('2d');
const LIB_KEY = 've.watermarks';
const PROJ_PREFIX = 've.project.';
const PREVIEW_MAX = 1100;
const MAX_HIST = 100;
const SYNC_LEAD = 0.15; // seconds: people tap slightly late, so start the caption a touch earlier

const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fileBase = n => n.replace(/\.[^.]+$/, '');

// ------------------------------------------------------------------ data

function newTextWm(name = 'Text watermark') {
  return { id: uid(), name, type: 'text', text: '© Your name', font: 'Nirmala UI', bold: true, color: '#ffffff',
    outline: false, outlineColor: '#000000', shadow: true, size: 3.5, opacity: 0.7, rot: 0, x: 0.88, y: 0.94, imgData: null };
}
function newImageWm(name, imgData) {
  return { id: uid(), name, type: 'image', text: '', font: 'Nirmala UI', bold: false, color: '#ffffff',
    outline: false, outlineColor: '#000000', shadow: false, size: 14, opacity: 0.85, rot: 0, x: 0.9, y: 0.12, imgData };
}

function loadLibrary() {
  try {
    const l = JSON.parse(localStorage.getItem(LIB_KEY) || 'null');
    if (Array.isArray(l) && l.length) return l;
  } catch (e) { /* ignore */ }
  return [newTextWm('My text watermark')];
}
function saveLibrary() {
  try { localStorage.setItem(LIB_KEY, JSON.stringify(state.library)); flashSaved(); }
  catch (e) { alert('The browser storage is full, so this watermark could not be saved. Delete unused watermarks or use a smaller image.'); }
}

function defaultProject(duration) {
  return {
    v: 2,
    clips: [],   // the timeline: [{ id, grp, src, in, out }]
    sources: [], // the videos used: [{ id, name, size, lastModified, duration }]
    format: { preset: '16:9-1080', fit: 'fit', bg: 'blur', color: '#000000', cropX: 0.5, guides: false },
    wm: { enabled: false, id: null },
    captions: {
      enabled: true, script: '', cues: [],
      style: { size: 5.2, pos: 'bottom', margin: 6, color: '#ffffff', bgOpacity: 0.55, font: 'Nirmala UI', bold: true, outline: false },
    },
    groups: [], // drawings/pictures that share one time (groups.js)
    endFade: null, // { type, dur }: the video fades out at its end
    overlays: [], // pictures / memes / GIFs and the inset video, see overlays.js
    audio: { origVol: 1, mute: false, clean: false, strength: 'strong', level: false, clips: [] },
    export: { quality: 'standard', maxFps: '0', audio: true, disk: true },
  };
}
function mergeDefaults(def, saved) {
  if (saved === undefined || saved === null) return def;
  const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!plain(def) || !plain(saved)) return saved;
  const out = { ...def };
  for (const k of Object.keys(saved)) out[k] = (k in def) ? mergeDefaults(def[k], saved[k]) : saved[k];
  return out;
}

const state = {
  file: null, probe: null, duration: 0, sources: new Map(), // id -> { id, file, url, el, name, duration, probe }
  project: defaultProject(0), segs: [], library: loadLibrary(),
  wmImage: null, wmImageKey: '', cutStart: null, lastSel: -2,
  hist: { items: [], pos: 0, checks: [] }, // the steps taken, and named checkpoints
  images, // pictures used by cards: id -> { src, w, h }
  sync: { on: false, i: 0 }, dirty: true, exporting: false, abort: null, dragging: false, lastCue: -2,
};
window.__ve = state; // handy for debugging
const P = () => state.project;
const resources = { wm: null, wmImage: null };
const player = new TimelinePlayer(id => { const x = state.sources.get(id); return x && x.el ? x : undefined; });
window.__player = player;
const audioUI = createAudioUI({ $, P, vid: player, state, changed,
  getSegments: (t0, t1) => K.segmentsBetween(P().clips, t0, t1, segExtra) });

const pack = createPack({
  state, P, PROJ_PREFIX,
  saveLibrary: () => saveLibrary(), refreshWmSelect: () => refreshWmSelect(),
  openFile: (f, v) => openFile(f, v), reattach: (m, f) => reattach(m, f),
  download: (b, n) => download(b, n),
  histForSave: () => histForSave(),
  notify: (text, kind) => { renderRecent(); alert(text); setChip(kind === 'ok' ? 'Done' : text, kind === 'ok' ? 'ok' : 'warn'); },
  pkgBusy: b => {
    if (b) $('pkgPickWrap').hidden = true;
    $('pkgProgWrap').hidden = !b; $('pkgCancel').hidden = !b;
    $('pkgSave').disabled = b; $('pkgSaveLight').disabled = b; $('pkgOpen').disabled = b;
    if (b) { $('pkgBar').style.width = '0%'; $('pkgText').textContent = 'Starting…'; $('pkgMsg').hidden = true; }
  },
  pkgNeedVideos: names => {
    document.querySelector('.tabs button[data-tab=proj]').click();
    $('pkgPickWrap').hidden = false;
    $('pkgPickText').textContent = `Now choose the video files this project used (select them all at once): ${names.map(n => '“' + n + '”').join(', ')}. Your steps and captions will be applied to them.`;
    $('pkgMsg').hidden = true;
  },
  pkgProgress: (f, text) => { $('pkgBar').style.width = (f * 100).toFixed(1) + '%'; $('pkgText').textContent = text; },
  pkgMessage: (kind, text) => { const r = $('pkgMsg'); r.hidden = false; r.className = 'result ' + kind; r.textContent = text; },
});

// ------------------------------------------------------------------ persistence

let saveTimer = null;
function projKey() {
  const f = state.file;
  return f ? `${PROJ_PREFIX}${f.name}|${f.size}|${f.lastModified}` : null;
}
function flashSaved() {
  const s = $('saved');
  s.textContent = 'Saved ✓';
  clearTimeout(flashSaved.t);
  flashSaved.t = setTimeout(() => (s.textContent = ''), 1500);
}
function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const k = projKey();
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(state.project)); flashSaved(); }
  catch (e) { $('saved').textContent = 'Not saved (storage full)'; }
}
function changed(redraw = true) {
  if (redraw) state.dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 400);
}
// never lose the last change: save at once when the page is closed, hidden or switched away from
window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && saveTimer) saveNow(); });

// ------------------------------------------------------------------ helpers

const isCard = c => c && c.kind === 'card';
const segExtra = c => (isCard(c) ? { kind: 'card', card: c.card } : { probe: srcProbe(c.src) });
// the first real video in the timeline (or the main video): sets the picture size and frame rate
const refSrcId = () => { const c = P().clips.find(x => !isCard(x)); return c ? c.src : 's0'; };
const srcProbe = id => { const x = state.sources.get(id); return x ? x.probe : undefined; };
const srcName = id => { const x = state.sources.get(id); if (x) return x.name; const m = P().sources.find(q => q.id === id); return m ? m.name : 'video'; };
const srcColor = id => Math.max(0, P().sources.findIndex(q => q.id === id)) % 5;
const curIdx = () => { const l = K.locate(P().clips, player.currentTime); return l ? l.i : -1; };
const missingSources = () => {
  const used = new Set(P().clips.map(c => c.src));
  P().overlays.forEach(o => { if (o.type === 'pip') used.add(o.src); });
  return P().sources.filter(x => used.has(x.id) && !state.sources.has(x.id));
};

function recalc() {
  const p = P();
  player.setClips(p.clips);
  state.duration = K.total(p.clips);
  state.segs = K.segmentsBetween(p.clips, 0, state.duration, segExtra);
  p.overlays.forEach(o => { if (o.type === 'image' && !images.has(o.imgId)) ensureImage(o.imgId).then(() => { state.dirty = true; }); });
  p.clips.forEach(c => { if (isCard(c) && c.card.bg.kind === 'image' && !images.has(c.card.bg.imgId)) ensureImage(c.card.bg.imgId).then(() => { state.dirty = true; }); });
  $('seek').max = state.duration || 1;
  renderTimeline();
  renderMissing();
  const nSrc = new Set(p.clips.map(c => c.src)).size;
  $('trimInfo').textContent = !state.file ? ''
    : state.cutStart !== null ? `Removal starts at ${fmtTime(state.cutStart, false)}: move to where it ends and press C`
    : `${p.clips.length} clip${p.clips.length === 1 ? '' : 's'} · ${nSrc} video${nSrc === 1 ? '' : 's'}`;
  $('editedLabel').textContent = state.file ? `Edited length ${fmtTime(state.duration, false)}` : '';
  G.syncGroups(p);
  renderOverlays();
  refreshTrUI();
  layoutCanvas();
  updateExportInfo();
  state.dirty = true;
}

function dims() {
  const x = state.sources.get(refSrcId());
  const vw = (x && x.el.videoWidth) || 1920, vh = (x && x.el.videoHeight) || 1080;
  return outputSize(P().format.preset, vw, vh);
}
function layoutCanvas() {
  const { w, h } = dims();
  const k = Math.min(1, PREVIEW_MAX / Math.max(w, h));
  const cw = Math.round(w * k), ch = Math.round(h * k);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
  state.dirty = true;
}

function selectedWm() { return state.library.find(w => w.id === P().wm.id) || null; }
function syncResources() {
  const wm = selectedWm();
  resources.wm = wm;
  if (wm && wm.type === 'image' && wm.imgData) {
    const key = wm.id + ':' + wm.imgData.length;
    if (state.wmImageKey !== key) {
      state.wmImageKey = key;
      const img = new Image();
      img.onload = () => { state.wmImage = img; resources.wmImage = img; state.dirty = true; };
      img.src = wm.imgData;
    }
  } else { state.wmImage = null; state.wmImageKey = ''; }
  resources.wmImage = state.wmImage;
  state.dirty = true;
}

// ------------------------------------------------------------------ opening a video

function makeSrcEl(url) {
  const el = document.createElement('video');
  el.className = 'srcvid';
  el.preload = 'auto';
  el.playsInline = true;
  el.src = url;
  document.body.appendChild(el);
  return el;
}
async function loadSource(id, file) {
  const url = URL.createObjectURL(file);
  const el = makeSrcEl(url);
  try {
    await new Promise((res, rej) => {
      el.onloadedmetadata = res;
      el.onerror = () => rej(new Error('This browser cannot play this video file.'));
    });
  } catch (e) { el.remove(); URL.revokeObjectURL(url); throw e; }
  el.onerror = null;
  const src = { id, file, url, el, name: file.name, duration: el.duration, probe: null };
  state.sources.set(id, src);
  el.addEventListener('loadeddata', () => { layoutCanvas(); state.dirty = true; });
  probeAny(file).then(pr => {
    src.probe = pr;
    if (id === firstSrcId()) {
      state.probe = pr;
      if (!pr.ok) setChip('Preview works, but this file cannot be exported. ' + pr.reason, 'warn');
      else {
        const v = pr.video;
        const bits = [`${v.dispW}×${v.dispH}`, `${pr.fps.toFixed(0)} fps`, v.codec.split('.')[0].toUpperCase(),
          pr.audio ? (pr.audio.isAAC ? 'AAC audio' : pr.audio.codec + ' audio') : 'no audio', fmtTime(src.duration, false)];
        setChip('✓ ' + bits.join(' · '), pr.notes.length ? 'warn' : 'ok');
      }
    } else if (!pr.ok) setChip(`“${src.name}” will preview, but cannot be exported. ` + pr.reason, 'warn');
    recalc();
  });
  return src;
}
const firstSrcId = () => refSrcId();

function dropAllSources() {
  for (const e of pipEls.values()) e.el.remove();
  pipEls.clear();
  for (const x of state.sources.values()) { try { x.el.pause(); } catch (e) { /* ignore */ } x.el.remove(); URL.revokeObjectURL(x.url); }
  state.sources.clear();
}

// A project saved by phase 1 had trim + cuts on one video: turn that into clips and move captions/voices to the new time line.
function migrateOld(p, saved, duration) {
  const t = saved.trim || { in: 0, out: duration };
  let clips = keepSegments(t.in, t.out > 0 ? t.out : duration, saved.cuts || []).map(g => ({ id: K.uid(), grp: 'g0', src: 's0', in: g.s, out: g.e }));
  if (!clips.length) clips = [{ id: K.uid(), grp: 'g0', src: 's0', in: 0, out: duration }];
  const old = [{ id: 'x', grp: 'g0', src: 's0', in: 0, out: duration }];
  p.captions.cues = K.remapItems(old, clips, p.captions.cues, c => c.start, c => c.end - c.start, (c, s, l) => { c.start = s; c.end = s + l; }).items;
  p.audio.clips = K.remapItems(old, clips, p.audio.clips, c => c.start, c => c.dur, (c, s) => { c.start = s; }).items;
  p.clips = clips;
  delete p.trim; delete p.cuts;
}
function clipsValid(p, duration) {
  if (!Array.isArray(p.clips) || !p.clips.length || !Array.isArray(p.sources)) return false;
  const ids = new Set(p.sources.map(x => x.id));
  return p.clips.every(c => c && (c.kind === 'card' ? c.card && c.card.bg : ids.has(c.src)) && c.out > c.in && c.in >= 0 &&
    (c.src !== 's0' || c.out <= duration + 0.5));
}

async function openFile(file, virtual = false) {
  if (!file) return;
  setChip(virtual ? 'Opening slideshow…' : 'Reading video…', '');
  if (player.playing) player.pause();
  let src;
  const oldSources = new Map(state.sources);
  state.sources = new Map();
  if (!virtual) {
    try { src = await loadSource('s0', file); }
    catch (e) { state.sources = oldSources; setChip(e.message, 'warn'); return; }
    state.sources = new Map([['s0', src]]);
  }
  state.virtual = !!virtual; // a project with no main video file: it starts from title cards / pictures
  for (const x of oldSources.values()) { try { x.el.pause(); } catch (e) { /* ignore */ } x.el.remove(); URL.revokeObjectURL(x.url); }
  const storedHist = await histGet(`${PROJ_PREFIX}${file.name}|${file.size}|${file.lastModified}`);
  state.file = file;
  state.probe = null;
  const d = src ? src.duration : 0;
  const saved = (() => { try { return JSON.parse(localStorage.getItem(projKey()) || 'null'); } catch (e) { return null; } })();
  const p = mergeDefaults(defaultProject(d), saved);
  const me = src ? { id: 's0', name: file.name, size: file.size, lastModified: file.lastModified, duration: d } : null;
  p.sources = [...(me ? [me] : []), ...(Array.isArray(p.sources) ? p.sources.filter(x => x.id !== 's0') : [])];
  if (saved && !clipsValid(p, d)) {
    if (saved.trim && !(Array.isArray(saved.clips) && saved.clips.length)) migrateOld(p, saved, d);
    else p.clips = [];
  }
  if (!clipsValid(p, d)) {
    p.sources = me ? [me] : [];
    p.clips = me ? [{ id: K.uid(), grp: 'g0', src: 's0', in: 0, out: d }]
      : [newCardClip(newCard({ text: file.name.replace(/\.slideshow$/, '') }), 4)];
  }
  state.project = p;
  state.cutStart = null;
  const wasSaved = !!saved;
  if (storedHist && storedHist.items && storedHist.items[storedHist.pos] && (() => { try { return JSON.stringify(JSON.parse(storedHist.items[storedHist.pos].snap).clips) === JSON.stringify(p.clips); } catch (e) { return false; } })()) {
    state.hist = { items: storedHist.items, pos: storedHist.pos, checks: storedHist.checks || [] };
  } else histFresh(wasSaved ? 'Opened saved project' : virtual ? 'New slideshow' : 'Opened video');
  if (virtual) setChip('Slideshow project: add title cards and pictures in the Cards tab. You can add videos later.', 'ok');
  $('dropzone').hidden = true;
  applyProjectToUI();
  recalc();
  player.seek(0);
  updateUndoButtons();
  state.dirty = true;
  changed(false);
}

// A project that starts without any video: a pretend file just gives it a name to be saved under.
function startSlideshow() {
  const name = (prompt('Name this slideshow project:', 'My slideshow') || '').trim().replace(/[\\/:*?"<>|]/g, '_');
  if (!name) return;
  openFile(new File([], name + '.slideshow', { lastModified: Date.now() }), true);
}
function renderRecent() {
  const box = $('recentShows');
  box.textContent = '';
  const items = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const m = k.startsWith(PROJ_PREFIX) && k.slice(PROJ_PREFIX.length).match(/^(.*\.slideshow)\|0\|(\d+)$/);
    if (m) items.push({ name: m[1], lm: Number(m[2]) });
  }
  items.sort((a, b) => b.lm - a.lm).slice(0, 5).forEach(it => {
    const b = document.createElement('button');
    b.textContent = 'Continue “' + it.name.replace(/\.slideshow$/, '') + '”';
    b.onclick = e => { e.stopPropagation(); openFile(new File([], it.name, { lastModified: it.lm }), true); };
    box.appendChild(b);
  });
}

// Add another video to the timeline at the playhead.
async function addVideoFile(file) {
  if (!file) return;
  if (!state.file) { openFile(file); return; }
  if (state.exporting) return;
  const id = 'v' + K.uid();
  let src;
  try { src = await loadSource(id, file); }
  catch (e) { alert(e.message); return; }
  const p = P();
  p.sources.push({ id, name: file.name, size: file.size, lastModified: file.lastModified, duration: src.duration });
  player.pause();
  const T = player.currentTime;
  const clip = { id: K.uid(), grp: K.uid(), src: id, in: 0, out: src.duration };
  const r = K.insertAt(p.clips, T, clip);
  const start = K.layout(r.clips)[r.at].start;
  commit(r.clips, { seek: start, label: `Inserted “${file.name}”` });
  setChip(`Added “${file.name}” at ${fmtTime(start, false)}`, 'ok');
}

// A video used by the project that is not open (e.g. after reloading the page): the user picks the file again.
function renderMissing() {
  const box = $('missing');
  box.textContent = '';
  for (const m of missingSources()) {
    const row = document.createElement('div');
    row.className = 'mrow';
    const t = document.createElement('span');
    t.textContent = `⚠ The video “${m.name}” is not open. It shows as black until you open it again.`;
    const b = document.createElement('button');
    b.textContent = 'Open it again';
    b.onclick = () => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'video/*,.mp4,.mov,.m4v,.mkv,.webm';
      inp.onchange = () => { if (inp.files[0]) reattach(m, inp.files[0]); };
      inp.click();
    };
    row.append(t, b);
    box.appendChild(row);
  }
}
async function reattach(m, file) {
  const need = Math.max(0, ...P().clips.filter(c => c.src === m.id).map(c => c.out));
  let src;
  try { src = await loadSource(m.id, file); } catch (e) { alert(e.message); return; }
  if (src.duration < need - 0.5) {
    alert(`That file is only ${fmtTime(src.duration, false)} long, but the timeline uses up to ${fmtTime(need, false)} of it. It is probably the wrong file.`);
    state.sources.delete(m.id); src.el.remove(); URL.revokeObjectURL(src.url);
    return;
  }
  const T = player.currentTime;
  recalc();
  player.seek(T);
}

function setChip(text, cls) {
  const c = $('chip');
  c.textContent = text;
  c.className = 'chip ' + (cls || '');
}

// ------------------------------------------------------------------ preview drawing & playback

function drawGuides(W, H) {
  ctx.save();
  ctx.strokeStyle = 'rgba(255,220,80,0.9)';
  ctx.setLineDash([8, 6]);
  ctx.lineWidth = 2;
  ctx.strokeRect(W * 0.05, H * 0.14, W * 0.9, H * 0.64);
  ctx.fillStyle = 'rgba(255,220,80,0.9)';
  ctx.font = `${Math.round(H * 0.018)}px Segoe UI, Arial`;
  ctx.fillText('safe area (approx.)', W * 0.05 + 6, H * 0.14 + Math.round(H * 0.025));
  ctx.restore();
}

// ---- overlays: preview ----
const pipEls = new Map(); // overlay id -> { el, srcId }
function pipElFor(o) {
  const src = state.sources.get(o.src);
  if (!src) return null;
  let e = pipEls.get(o.id);
  if (e && e.srcId !== o.src) { e.el.remove(); pipEls.delete(o.id); e = null; }
  if (!e) {
    const el = makeSrcEl(src.url);
    el.muted = true;
    el.addEventListener('seeked', () => { state.dirty = true; });
    el.addEventListener('loadeddata', () => { state.dirty = true; });
    e = { el, srcId: o.src };
    pipEls.set(o.id, e);
  }
  return e.el;
}
function pipSync(t) {
  const live = new Set(P().overlays.map(o => o.id));
  for (const [id, e] of pipEls) if (!live.has(id)) { e.el.remove(); pipEls.delete(id); }
  for (const o of P().overlays) {
    if (o.type !== 'pip') continue;
    const el = pipElFor(o);
    if (!el) continue;
    const active = OV.isActive(o, t);
    if (!active) { if (!el.paused) el.pause(); continue; }
    const want = clamp(o.srcIn + (t - o.start), 0, Math.max(0, (el.duration || 1e9) - 0.05));
    if (player.playing) {
      if (Math.abs(el.currentTime - want) > 0.3 && !el.seeking) el.currentTime = want;
      if (el.paused) el.play().catch(() => {});
    } else {
      if (!el.paused) el.pause();
      if (!el.seeking && Math.abs(el.currentTime - want) > 0.03) el.currentTime = want;
    }
  }
}
function overlaysNow(t) {
  if (!P().overlays.length || !state.file) { state.ovDraw = []; return []; }
  pipSync(t);
  state.ovDraw = OV.frameOverlays(P(), t, o => {
    const el = pipElFor(o);
    return el && el.readyState >= 2 && el.videoWidth ? { src: el, w: el.videoWidth, h: el.videoHeight, rot: 0 } : null;
  }, images);
  return state.ovDraw;
}
function drawSelection() {
  const id = state.selOv;
  if (!id || !state.ovDraw) return;
  const it = state.ovDraw.find(x => x.o.id === id);
  if (!it || !it.rect) return;
  const r = it.rect;
  ctx.save();
  ctx.strokeStyle = '#4da3ff'; ctx.lineWidth = Math.max(2, canvas.width * 0.003); ctx.setLineDash([10, 7]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  ctx.restore();
}

const cardCv = document.createElement('canvas'), cardCtx = cardCv.getContext('2d');
const nextCv = document.createElement('canvas'), nextCtx = nextCv.getContext('2d');
function trNow(t, W, H) {
  if (!state.file) return null;
  const tr = TR.transitionAt(P(), t);
  if (tr && tr.type === 'dissolve') {
    if (nextCv.width !== W || nextCv.height !== H) { nextCv.width = W; nextCv.height = H; }
    const n = tr.next;
    drawCard(nextCtx, W, H, n.card, n.in / Math.max(0.001, n.card.dur || (n.out - n.in)), images);
    tr.nextCv = nextCv;
  }
  return tr;
}
function draw() {
  const W = canvas.width, H = canvas.height;
  const t = state.file ? player.currentTime : 0;
  const cur = state.file ? player.clips[player.idx] : null;
  if (isCard(cur)) {
    if (cardCv.width !== W || cardCv.height !== H) { cardCv.width = W; cardCv.height = H; }
    drawCard(cardCtx, W, H, cur.card, (cur.in + Math.max(0, t - player.starts[player.idx])) / Math.max(0.001, cur.card.dur || (cur.out - cur.in)), images);
    const ov = overlaysNow(t);
    renderFrame(ctx, W, H, cardCv, W, H, 0, P(), resources, t, ov, trNow(t, W, H));
  } else {
    const fr = state.file ? player.frame() : null;
    const ov = overlaysNow(t);
    renderFrame(ctx, W, H, fr ? fr.el : null, fr ? fr.w : 16, fr ? fr.h : 9, 0, P(), resources, t, ov, trNow(t, W, H));
  }
  state.zt = M.zoomTransform(P(), t, W, H);
  drawSelection();
  if (P().format.guides) drawGuides(W, H);
  updateTransport(t);
}

function updateTransport(t) {
  $('timeLabel').textContent = `${fmtTime(t)} / ${fmtTime(state.duration || 0)}`;
  if (!state.dragging) $('seek').value = t;
  const d = state.duration || 0;
  $('playhead').style.left = (d ? Math.min(100, t / d * 100) : 0) + '%';
  if ($('fxPlayhead')) $('fxPlayhead').style.left = (d ? Math.min(100, t / d * 100) : 0) + '%';
  const sel = state.file ? curIdx() : -1;
  if (sel !== state.lastSel) {
    state.lastSel = sel;
    refreshCardEditor();
    refreshTrUI();
    document.querySelectorAll('#tl .clipblk').forEach((el, i) => el.classList.toggle('sel', i === sel));
  }
  const idx = P().captions.cues.findIndex(c => t >= c.start && t < c.end);
  if (idx !== state.lastCue) {
    state.lastCue = idx;
    document.querySelectorAll('#cueList .cue').forEach((el, i) => el.classList.toggle('active', i === idx));
  }
}

function loop() {
  if (state.file) { player.tick(); if (!player.paused) state.dirty = true; }
  audioUI.tick();
  if (state.dirty) { state.dirty = false; draw(); }
  requestAnimationFrame(loop);
}

function togglePlay() {
  if (!state.file) return;
  if (player.paused) player.play(); else player.pause();
}
function seekTo(t) {
  if (!state.file) return;
  player.seek(clamp(t, 0, state.duration));
  state.dirty = true;
}

// ------------------------------------------------------------------ cards (title cards & picture slides)

const newCardClip = (card, dur) => ({ id: K.uid(), grp: K.uid(), kind: 'card', src: 'card', in: 0, out: dur, card: { ...card, dur } });
const curClip = () => (state.file ? P().clips[curIdx()] : null);
const sameGrp = c => P().clips.filter(x => x.grp === c.grp);

function refreshCardEditor() {
  const c = curClip(), on = isCard(c);
  $('cdEd').hidden = !on; $('cdNone').hidden = on;
  if (!on) return;
  const k = c.card, bg = k.bg;
  $('cdText').value = k.text; $('cdFont').value = k.font; $('cdSize').value = k.size; $('cdPos').value = k.pos;
  $('cdColor').value = k.color; $('cdBold').checked = !!k.bold; $('cdOutline').checked = !!k.outline; $('cdBox').value = k.box || 0;
  $('cdBg').value = bg.kind; $('cdC1').value = bg.color; $('cdC2').value = bg.color2;
  $('cdC2Row').hidden = bg.kind !== 'gradient'; $('cdC1').parentElement.hidden = bg.kind === 'image';
  $('cdPicRow').hidden = bg.kind !== 'image';
  $('cdPicName').textContent = bg.imgName || 'no picture chosen';
  $('cdFit').value = bg.fit || 'fit'; $('cdZoom').value = k.zoom || 'none';
  $('cdFi').value = String(k.fadeIn || 0); $('cdFo').value = String(k.fadeOut || 0);
  const whole = sameGrp(c).length === 1 && c.in === 0 && Math.abs(c.out - k.dur) < 0.001;
  $('cdDur').value = (c.out - c.in).toFixed(1); $('cdDur').disabled = !whole;
  $('cdDurNote').textContent = whole ? '' : 'This card was split: change its length with Trim or Remove.';
}
// change a field of the card under the playhead (all pieces of a split card stay alike)
function setCard(patch, bgPatch) {
  const c = curClip();
  if (!isCard(c)) return;
  for (const x of sameGrp(c)) { Object.assign(x.card, patch); if (bgPatch) Object.assign(x.card.bg, bgPatch); }
  renderTimeline(); refreshCardEditor();
  state.dirty = true; changed();
}
async function pickImages(files) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    setChip(`Adding picture ${i + 1} of ${files.length}…`, '');
    try { out.push({ ...(await importImageFile(files[i])) }); }
    catch (e) { alert(e.message); }
  }
  return out;
}
// ------------------------------------------------------------------ overlays tab
const ovById = id => P().overlays.find(o => o.id === id);
// one undoable step: remember how things were, change, then record the step
function withStep(label, fn) {
  if (state.exporting) return;
  state.hist.items[state.hist.pos].snap = snapshot();
  fn();
  G.syncGroups(P());
  histPush(label);
  recalc(); renderOverlays(); changed(); updateUndoButtons(); histSaveSoon();
}
function renderOverlays() {
  const list = $('ovList');
  if (!list) return;
  if (state.selOv && state.selOv !== state.lastSelOv) state.selGrp = null; // picking a drawing leaves the group
  state.lastSelOv = state.selOv;
  const sel = ovById(state.selOv);
  if (!sel) state.selOv = null;
  const fill = (box, items, icon) => {
    box.textContent = '';
    if (!items.length) { const m = document.createElement('p'); m.className = 'muted small'; m.textContent = 'Nothing added yet.'; box.appendChild(m); }
    items.sort((a, b) => a.start - b.start).forEach(o => {
      const r = document.createElement('div');
      r.className = 'orow' + (o.id === state.selOv ? ' sel' : '');
      const a = document.createElement('span'), b = document.createElement('span'), c = document.createElement('span');
      a.textContent = icon(o); b.textContent = o.name; c.className = 't';
      c.textContent = `${fmtTime(o.start, false)} – ${fmtTime(o.start + o.len, false)}`;
      r.append(a, b, c);
      r.onclick = () => { state.selOv = o.id; player.pause(); player.seek(clamp(o.start + 0.05, 0, state.duration)); renderOverlays(); state.dirty = true; };
      box.appendChild(r);
    });
  };
  renderGroups();
  renderLanes();
  const all = P().overlays;
  fill(list, all.filter(o => !M.isMark(o)), o => (o.type === 'pip' ? '🎞' : '🖼'));
  fill($('hlList'), all.filter(M.isMark), o => MARK_ICON[o.type]);
  const o = sel;
  $('ovEditor').hidden = !o || M.isMark(o);
  $('hlEditor').hidden = !o || !M.isMark(o);
  if (!o) return;
  const setv = (id, v) => { const e = $(id); if (document.activeElement !== e) e.value = v; };
  if (M.isMark(o)) {
    $('hsName').textContent = o.name;
    document.querySelectorAll('[data-hsfor]').forEach(n => { n.hidden = !n.dataset.hsfor.split(' ').includes(o.type); });
    setv('hsStart', o.start.toFixed(2)); setv('hsLen', o.len.toFixed(2));
    setv('hsColor', o.color); setv('hsWidth', o.width); setv('hsOpacity', Math.round((o.opacity ?? 1) * 100));
    $('hsBlink').checked = !!o.blink; $('hsFill').checked = !!o.fill;
    if (o.type === 'zoom') setv('hsScale', o.scale);
    if (o.type === 'sticker') setv('hsSize', Math.round(o.size * 100));
    if (o.type === 'spot') { setv('hsDim', Math.round((o.dim ?? 0.65) * 100)); setv('hsSpotShape', o.shape); }
    return;
  }
  $('ovName').textContent = o.name;
  document.querySelectorAll('[data-ovfor]').forEach(n => { n.hidden = n.dataset.ovfor !== o.type; });
  setv('ovStart', o.start.toFixed(2)); setv('ovLen', o.len.toFixed(2));
  setv('ovSize', Math.round(o.w * 100)); setv('ovOpacity', Math.round((o.opacity ?? 1) * 100));
  if (o.type === 'pip') {
    setv('ovShape', o.shape); $('ovBorder').checked = !!o.border; setv('ovSrcIn', o.srcIn.toFixed(2));
    const box = $('ovSwaps'); box.textContent = '';
    o.swaps.forEach((w, i) => {
      const r = document.createElement('div'); r.className = 'srow';
      const t = document.createElement('span'); t.textContent = `⇄ ${fmtTime(o.start + w.at, false)} for ${w.dur} s`;
      const x = document.createElement('button'); x.textContent = '✕'; x.title = 'Remove this swap';
      x.onclick = () => withStep('Removed a swap', () => { o.swaps.splice(i, 1); });
      r.append(t, x); box.appendChild(r);
    });
  } else { setv('ovRot', Math.round(o.rot || 0)); setv('ovAnim', o.anim); }
}
const MARK_ICON = { arrow: '➜', pen: '✏', box: '▭', oval: '◯', spot: '🔦', ripple: '👆', sticker: '⭐', zoom: '🔍' };
// ---- groups + the strip above the timeline ----
const grById = id => P().groups.find(g => g.id === id);
const ovIcon = o => (o.type === 'pip' ? '🎞' : o.type === 'image' ? '🖼' : MARK_ICON[o.type]);
function renderGroups() {
  if (!$('grPick')) return;
  const p = P();
  // 1) things that can be ticked (not yet in a group; no inset videos)
  const pick = $('grPick'); pick.textContent = '';
  state.pick = (state.pick || []).filter(id => { const o = ovById(id); return o && !o.grp && o.type !== 'pip'; });
  const free = p.overlays.filter(o => !o.grp && o.type !== 'pip').sort((a, b) => a.start - b.start);
  if (!free.length) { const m = document.createElement('p'); m.className = 'muted small'; m.textContent = 'Draw or add something first; drawings that are not in a group appear here.'; pick.appendChild(m); }
  free.forEach(o => {
    const n = state.pick.indexOf(o.id) + 1;
    const r = document.createElement('div'); r.className = 'orow' + (n ? ' sel' : '');
    const nb = document.createElement('span'); nb.className = 'nb' + (n ? '' : ' off'); nb.textContent = n || '○';
    const b = document.createElement('span'); b.textContent = `${ovIcon(o)} ${o.name}`;
    const c = document.createElement('span'); c.className = 't'; c.textContent = `${fmtTime(o.start, false)} – ${fmtTime(o.start + o.len, false)}`;
    r.append(nb, b, c);
    r.onclick = () => { const i = state.pick.indexOf(o.id); if (i >= 0) state.pick.splice(i, 1); else state.pick.push(o.id); renderGroups(); };
    pick.appendChild(r);
  });
  $('grMake').disabled = state.pick.length < 2;
  $('grPickUndo').disabled = !state.pick.length; $('grPickClear').disabled = !state.pick.length;
  $('grMsg').textContent = state.pick.length === 1 ? 'Tick at least one more.' : '';
  // 2) the groups
  const gl = $('grList'); gl.textContent = '';
  p.groups.slice().sort((a, b) => a.start - b.start).forEach(g => {
    const r = document.createElement('div'); r.className = 'orow' + (g.id === state.selGrp ? ' sel' : '');
    const a = document.createElement('span'), b = document.createElement('span'), c = document.createElement('span');
    a.textContent = '▣'; b.textContent = `${g.name} (${g.order.length})`; c.className = 't'; c.textContent = `${fmtTime(g.start, false)} – ${fmtTime(g.start + g.len, false)}`;
    r.append(a, b, c);
    r.onclick = () => { state.selGrp = g.id; state.selOv = null; state.reorder = null; player.pause(); player.seek(clamp(g.start + 0.05, 0, state.duration)); renderOverlays(); state.dirty = true; };
    gl.appendChild(r);
  });
  // 3) the selected group
  const g = grById(state.selGrp);
  if (!g) state.selGrp = null;
  $('grEditor').hidden = !g;
  if (!g) return;
  $('grName').textContent = g.name;
  const setv = (id, v) => { const e = $(id); if (document.activeElement !== e) e.value = v; };
  setv('grNameIn', g.name); setv('grStart', g.start.toFixed(2)); setv('grLen', g.len.toFixed(2)); setv('grMode', g.mode);
  const mb = $('grMembers'); mb.textContent = '';
  const ro = state.reorder;
  g.order.forEach((id, i) => {
    const o = ovById(id); if (!o) return;
    const r = document.createElement('div'); r.className = 'orow';
    const shown = ro ? ro.indexOf(id) + 1 : i + 1;
    const nb = document.createElement('span'); nb.className = 'nb' + (shown ? '' : ' off'); nb.textContent = shown || '○';
    const b = document.createElement('span'); b.textContent = `${ovIcon(o)} ${o.name}`;
    r.append(nb, b);
    if (ro) {
      r.onclick = () => {
        if (ro.includes(id)) return;
        ro.push(id);
        if (ro.length === g.order.length) { const newOrder = [...ro]; state.reorder = null; withStep('Changed the order', () => { g.order = newOrder; G.applyGroup(P(), g); }); }
        else renderGroups();
      };
    } else {
      const up = document.createElement('button'), dn = document.createElement('button'), x = document.createElement('button');
      up.textContent = '▲'; dn.textContent = '▼'; x.textContent = '✕'; x.title = 'Take out of the group';
      up.disabled = i === 0; dn.disabled = i === g.order.length - 1;
      const swap = j => withStep('Changed the order', () => { const a = g.order; [a[i], a[j]] = [a[j], a[i]]; G.applyGroup(P(), g); });
      up.onclick = e => { e.stopPropagation(); swap(i - 1); };
      dn.onclick = e => { e.stopPropagation(); swap(i + 1); };
      x.onclick = e => { e.stopPropagation(); withStep('Took one out of the group', () => { g.order.splice(i, 1); delete o.grp; if (g.order.length) G.applyGroup(P(), g); }); };
      const sp = document.createElement('span'); sp.className = 't';
      sp.append(up, dn, x);
      r.append(sp);
      r.onclick = () => { state.selOv = id; state.selGrp = g.id; player.pause(); player.seek(clamp(o.start + 0.05, 0, state.duration)); state.dirty = true; };
    }
    mb.appendChild(r);
  });
  $('grReorder').hidden = !!ro; $('grReverse').hidden = !!ro;
  $('grReorderUndo').hidden = !ro; $('grReorderCancel').hidden = !ro;
  if (ro) { const m = document.createElement('p'); m.className = 'muted small'; m.textContent = `Click them in the order you want (${ro.length} of ${g.order.length}).`; mb.appendChild(m); }
}
// the strip above the timeline: one bar per drawing / picture / inset video, dashed bars for groups
function ovColor(o) {
  if (o.type === 'pip') return '#6366f1';
  if (o.type === 'image') return '#0d9488';
  if (o.type === 'zoom') return '#475569';
  if (o.type === 'spot') return '#64748b';
  return o.color || '#eab308';
}
function renderLanes() {
  const box = $('fxlane');
  if (!box) return;
  const p = P(), d = state.duration;
  const items = [];
  p.groups.forEach(g => items.push({ kind: 'g', id: g.id, start: g.start, len: g.len, label: '▣ ' + g.name }));
  p.overlays.forEach(o => items.push({ kind: 'o', id: o.id, start: o.start, len: o.len, label: `${ovIcon(o)} ${o.name}`, color: ovColor(o) }));
  box.hidden = !items.length || !d || !state.file;
  const inner = $('fxinner');
  inner.querySelectorAll('.fxbar').forEach(n => n.remove());
  if (box.hidden) return;
  items.sort((a, b) => a.start - b.start || (a.kind === 'g' ? -1 : 1));
  const ends = [];
  items.forEach(it => {
    let l = ends.findIndex(e => e <= it.start + 0.001);
    if (l < 0) { l = ends.length; ends.push(0); }
    ends[l] = it.start + it.len;
    const el = document.createElement('div');
    el.className = 'fxbar' + (it.kind === 'g' ? ' g' : '') + ((it.kind === 'g' ? it.id === state.selGrp : it.id === state.selOv) ? ' sel' : '');
    el.dataset.kind = it.kind; el.dataset.id = it.id;
    el.style.left = (it.start / d * 100) + '%';
    el.style.width = Math.max(0.8, it.len / d * 100) + '%';
    el.style.top = (l * 17 + 3) + 'px';
    if (it.color) el.style.background = it.color;
    el.textContent = it.label;
    el.title = `${it.label} · ${fmtTime(it.start, false)} – ${fmtTime(it.start + it.len, false)}`;
    inner.appendChild(el);
  });
  inner.style.height = (ends.length * 17 + 6) + 'px';
}
function bindGroups() {
  $('grMake').onclick = () => {
    const ids = [...state.pick];
    if (ids.length < 2) return;
    const mem = ids.map(ovById);
    const a = Math.min(...mem.map(o => o.start)), b = Math.max(...mem.map(o => o.start + o.len));
    const g = G.newGroup(`Group ${P().groups.length + 1}`, ids, a, Math.max(b - a, 0.8 * ids.length));
    state.pick = [];
    withStep(`Grouped ${ids.length} items`, () => { P().groups.push(g); G.applyGroup(P(), g); state.selGrp = g.id; state.selOv = null; });
  };
  $('grPickUndo').onclick = () => { state.pick.pop(); renderGroups(); };
  $('grPickClear').onclick = () => { state.pick = []; renderGroups(); };
  const sel = () => grById(state.selGrp);
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
  const edit = (label, fn) => { const g = sel(); if (g) withStep(label, () => { fn(g); G.applyGroup(P(), g); }); };
  Object.entries(G.MODES).forEach(([k, v]) => $('grMode').add(new Option(v, k)));
  $('grNameIn').addEventListener('change', () => { const g = sel(); if (g) withStep('Renamed group', () => { g.name = $('grNameIn').value.trim() || g.name; }); });
  $('grStart').addEventListener('change', () => edit('Group start time', g => { g.start = Math.max(0, num('grStart', g.start)); }));
  $('grLen').addEventListener('change', () => edit('Group length', g => { g.len = Math.max(0.4, num('grLen', g.len)); }));
  $('grNow').onclick = () => edit('Group start time', g => { g.start = player.currentTime; });
  $('grToEnd').onclick = () => edit('Group length', g => { g.len = Math.max(0.4, state.duration - g.start); });
  $('grMode').addEventListener('change', () => edit('How the group appears', g => { g.mode = $('grMode').value; }));
  $('grReverse').onclick = () => edit('Reversed the order', g => { g.order.reverse(); });
  $('grReorder').onclick = () => { state.reorder = []; renderGroups(); };
  $('grReorderUndo').onclick = () => { if (state.reorder) state.reorder.pop(); renderGroups(); };
  $('grReorderCancel').onclick = () => { state.reorder = null; renderGroups(); };
  $('grUngroup').onclick = () => { const g = sel(); if (g) withStep('Ungrouped', () => { g.order.forEach(id => { const o = ovById(id); if (o) delete o.grp; }); P().groups = P().groups.filter(x => x !== g); state.selGrp = null; }); };
  $('grDelete').onclick = () => { const g = sel(); if (g && confirm(`Delete the group “${g.name}” and its ${g.order.length} drawings?`)) withStep('Deleted a group', () => { const ids = new Set(g.order); P().overlays = P().overlays.filter(o => !ids.has(o.id)); P().groups = P().groups.filter(x => x !== g); state.selGrp = null; state.selOv = null; }); };

  // ---- strip above the timeline: select, move, resize ----
  const inner = $('fxinner');
  let drag = null;
  inner.addEventListener('pointerdown', ev => {
    const bar = ev.target.closest('.fxbar');
    if (!bar || !state.duration) return;
    const r = bar.getBoundingClientRect(), x = ev.clientX - r.left;
    const kind = bar.dataset.kind, id = bar.dataset.id;
    const it = kind === 'g' ? grById(id) : ovById(id);
    if (!it) return;
    drag = { kind, id, it, mode: x < 6 ? 'l' : (x > r.width - 6 ? 'r' : 'm'), x0: ev.clientX, s0: it.start, l0: it.len, pre: snapshot(), moved: false, w: inner.getBoundingClientRect().width };
    inner.setPointerCapture(ev.pointerId);
    ev.preventDefault();
  });
  inner.addEventListener('pointermove', ev => {
    if (!drag) return;
    const dx = ev.clientX - drag.x0;
    if (!drag.moved && Math.abs(dx) < 3) return;
    drag.moved = true;
    const dt = dx / drag.w * state.duration, it = drag.it, end0 = drag.s0 + drag.l0;
    if (drag.mode === 'm') it.start = Math.max(0, drag.s0 + dt);
    else if (drag.mode === 'l') { it.start = Math.min(end0 - 0.3, Math.max(0, drag.s0 + dt)); it.len = end0 - it.start; }
    else it.len = Math.max(0.3, drag.l0 + dt);
    it.start = Math.round(it.start * 100) / 100; it.len = Math.round(it.len * 100) / 100;
    if (drag.kind === 'g') G.applyGroup(P(), it); else G.syncGroups(P());
    changed(); renderLanes(); state.dirty = true;
  });
  const end = () => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.moved) {
      state.hist.items[state.hist.pos].snap = d.pre;
      histPush(d.kind === 'g' ? 'Moved a group on the timeline' : 'Moved on the timeline');
      updateUndoButtons(); histSaveSoon(); renderOverlays();
    } else {
      if (d.kind === 'g') { state.selGrp = d.id; state.selOv = null; document.querySelector('.tabs button[data-tab=hl]').click(); }
      else { state.selOv = d.id; state.selGrp = null; document.querySelector(`.tabs button[data-tab=${d.it.type === 'pip' || d.it.type === 'image' ? 'ov' : 'hl'}]`).click(); }
      player.pause(); player.seek(clamp(d.it.start + 0.05, 0, state.duration));
      renderOverlays(); state.dirty = true;
    }
  };
  inner.addEventListener('pointerup', end);
  inner.addEventListener('pointercancel', end);
}
function addOverlay(o, label) {
  withStep(label, () => { P().overlays.push(o); state.selOv = o.id; });
  document.querySelector('.tabs button[data-tab=ov]').click();
}
function bindOverlays() {
  const need = () => { if (!state.file) { $('ovMsg').textContent = 'Open a video (or start a slideshow) first.'; return false; } $('ovMsg').textContent = ''; return true; };
  $('ovAddPip').onclick = () => { if (need()) $('ovPipInput').click(); };
  $('ovAddImg').onclick = () => { if (need()) $('ovImgInput').click(); };
  $('ovPipInput').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const id = 'v' + uid();
    let src;
    try { src = await loadSource(id, f); } catch (err) { alert(err.message); return; }
    const T = player.currentTime;
    P().sources.push({ id, name: f.name, size: f.size, lastModified: f.lastModified, duration: src.duration });
    const len = Math.max(1, Math.min(src.duration, state.duration - T));
    addOverlay(OV.newPip(id, f.name, T, len), `Added inset video “${f.name}”`);
    setChip('Inset video added. Drag it in the preview to place it.', 'ok');
  };
  $('ovImgInput').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    for (const f of files) {
      try {
        setChip(`Adding “${f.name}”…`, '');
        const r = await importImageFile(f);
        const T = player.currentTime;
        addOverlay(OV.newImageOv(r.id, r.name, T, Math.max(1, Math.min(4, state.duration - T))), `Added picture “${r.name}”`);
      } catch (err) { alert(err.message); }
    }
    setChip('Picture added. Drag it in the preview to place it.', 'ok');
  };
  // edits that happen while typing or sliding: part of the current step
  const live = (id, fn, ev = 'input') => $(id).addEventListener(ev, () => { const o = ovById(state.selOv); if (!o) return; fn(o, $(id)); changed(); renderOverlaysSoft(); });
  const num = (e, d) => { const v = parseFloat(e.value); return Number.isFinite(v) ? v : d; };
  live('ovStart', (o, e) => { o.start = Math.max(0, num(e, o.start)); }, 'change');
  live('ovLen', (o, e) => { o.len = Math.max(0.2, num(e, o.len)); }, 'change');
  live('ovSize', (o, e) => { o.w = num(e, 30) / 100; });
  live('ovOpacity', (o, e) => { o.opacity = num(e, 100) / 100; });
  live('ovShape', (o, e) => { o.shape = e.value; }, 'change');
  live('ovBorder', (o, e) => { o.border = e.checked; }, 'change');
  live('ovSrcIn', (o, e) => { o.srcIn = Math.max(0, num(e, 0)); }, 'change');
  live('ovRot', (o, e) => { o.rot = num(e, 0); }, 'change');
  live('ovAnim', (o, e) => { o.anim = e.value; }, 'change');
  $('ovNowStart').onclick = () => { const o = ovById(state.selOv); if (o) { o.start = player.currentTime; changed(); renderOverlays(); } };
  $('ovToEnd').onclick = () => { const o = ovById(state.selOv); if (o) { o.len = Math.max(0.2, state.duration - o.start); changed(); renderOverlays(); } };
  document.querySelectorAll('[data-ovpos]').forEach(b => b.onclick = () => {
    const o = ovById(state.selOv); if (!o) return;
    const [x, y] = b.dataset.ovpos.split(',').map(Number);
    withStep('Moved overlay', () => { o.x = x; o.y = y; });
  });
  $('ovSwapAdd').onclick = () => {
    const o = ovById(state.selOv); if (!o) return;
    const at = player.currentTime - o.start;
    if (at < 0 || at >= o.len) { $('ovMsg').textContent = 'Move the playhead onto the inset video first.'; return; }
    const d = Math.max(0.5, num($('ovSwapDur'), 5));
    withStep('Swap inset and main video', () => { o.swaps.push({ at: Math.round(at * 100) / 100, dur: d }); o.swaps.sort((a, b) => a.at - b.at); });
  };
  $('ovDel').onclick = () => { const o = ovById(state.selOv); if (o) withStep(`Deleted “${o.name}”`, () => { P().overlays = P().overlays.filter(x => x !== o); state.selOv = null; }); };

  // drag in the preview
  let drag = null;
  const pt = ev => { const r = canvas.getBoundingClientRect(); const z = state.zt || { s: 1, tx: 0, ty: 0 }; return { x: ((ev.clientX - r.left) * canvas.width / r.width - z.tx) / z.s, y: ((ev.clientY - r.top) * canvas.height / r.height - z.ty) / z.s }; };
  canvas.addEventListener('pointerdown', ev => {
    if (!state.file || state.tool || !state.ovDraw || !state.ovDraw.length) return;
    const p = pt(ev);
    const hit = [...state.ovDraw].reverse().find(it => it.rect && it.o && p.x >= it.rect.x && p.x <= it.rect.x + it.rect.w && p.y >= it.rect.y && p.y <= it.rect.y + it.rect.h && !(it.kind === 'pip' && it.s > 0.5) && !(it.o.type === 'zoom' && it.o.id !== state.selOv) && !(it.o.type === 'spot' && it.o.id !== state.selOv));
    if (!hit) { if (state.selOv) { state.selOv = null; renderOverlays(); state.dirty = true; } return; }
    state.selOv = hit.o.id; renderOverlays();
    drag = { o: hit.o, dx: p.x - (hit.o.x || 0) * canvas.width, dy: p.y - (hit.o.y || 0) * canvas.height, last: p, pre: snapshot(), moved: false };
    canvas.setPointerCapture(ev.pointerId);
    state.dirty = true;
  });
  canvas.addEventListener('pointermove', ev => {
    if (!drag) return;
    const p = pt(ev);
    if (M.isMark(drag.o)) { M.moveMark(drag.o, (p.x - drag.last.x) / canvas.width, (p.y - drag.last.y) / canvas.height); drag.last = p; }
    else { drag.o.x = clamp((p.x - drag.dx) / canvas.width, 0, 1); drag.o.y = clamp((p.y - drag.dy) / canvas.height, 0, 1); }
    drag.moved = true; changed();
  });
  const end = () => {
    if (!drag) return;
    const d = drag; drag = null;
    if (d.moved) { state.hist.items[state.hist.pos].snap = d.pre; histPush('Moved overlay'); updateUndoButtons(); histSaveSoon(); }
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
}
// ---- transitions and looks ----
function trClip() { const i = curIdx(); return i >= 0 ? { i, c: P().clips[i] } : null; }
function refreshTrUI() {
  if (!$('trType')) return;
  const h = state.file ? trClip() : null, p = P();
  const info = $('trInfo');
  if (!h) { info.textContent = 'Open a video first.'; return; }
  const lay = K.layout(p.clips)[h.i];
  const nm = isCard(h.c) ? (h.c.card.bg.kind === 'image' ? 'picture slide' : 'title card') : srcName(h.c.src);
  info.textContent = `Clip ${h.i + 1} of ${p.clips.length} (${nm}) starts at ${fmtTime(lay.start, false)}. A transition here plays across the cut before it${h.i === 0 ? ' — this is the first clip, so it fades in at the start' : ''}.`;
  const tin = h.c.tin || { type: 'none', dur: 0.8 };
  if (document.activeElement !== $('trType')) $('trType').value = tin.type || 'none';
  if (document.activeElement !== $('trDur')) $('trDur').value = tin.dur || 0.8;
  $('trDurV').textContent = (+$('trDur').value).toFixed(1) + ' s';
  $('trNote').textContent = tin.type === 'dissolve' ? (isCard(h.c) ? '' : 'A crossfade only works into a title card or slide; here it will fade through black instead.') : '';
  const ef = p.endFade || { type: 'none', dur: 1 };
  $('efType').value = ef.type; $('efDur').value = ef.dur; $('efDurV').textContent = (+ef.dur).toFixed(1) + ' s';
  const sp = h.c.speed || 1, cardClip = isCard(h.c);
  $('spInfo').textContent = cardClip ? 'Title cards and slides have no speed. Change their time in the Cards tab.' : `Speed now: ${sp}×. This clip lasts ${fmtTime(lay.length, false)} on the timeline.`;
  document.querySelectorAll('#spBtns button,#spApply,#spAll').forEach(b => { b.disabled = cardClip; });
  document.querySelectorAll('#spBtns button').forEach(b => b.classList.toggle('active', !cardClip && +b.dataset.sp === sp));
  if (document.activeElement !== $('spCustom')) $('spCustom').value = sp;
  const fx = h.c.fx || {};
  $('fxPreset').value = fx.preset || 'none';
  $('fxBright').value = fx.bright ?? 100; $('fxContrast').value = fx.contrast ?? 100; $('fxSat').value = fx.sat ?? 100; $('fxBlur').value = fx.blur ?? 0;
}
function bindTransitions() {
  Object.entries(TR.TRANSITIONS).forEach(([k, v]) => $('trType').add(new Option(v, k)));
  Object.entries(TR.PRESETS).forEach(([k, v]) => $('fxPreset').add(new Option(v.label, k)));
  const withClip = (fn, label) => {
    if (!state.file) return;
    const h = trClip(); if (!h) return;
    const clips = P().clips.map((c, i) => (i === h.i ? fn({ ...c }) : c));
    commit(clips, { seek: player.currentTime, label });
    refreshTrUI();
  };
  const setTin = () => withClip(c => {
    const type = $('trType').value, dur = +$('trDur').value;
    if (type === 'none') delete c.tin; else c.tin = { type, dur };
    return c;
  }, 'Transition');
  $('trType').onchange = setTin;
  $('trDur').oninput = () => { $('trDurV').textContent = (+$('trDur').value).toFixed(1) + ' s'; };
  $('trDur').onchange = () => { if ($('trType').value !== 'none') setTin(); };
  $('trPreview').onclick = () => {
    const h = trClip(); if (!h) return;
    const lay = K.layout(P().clips)[h.i];
    player.seek(Math.max(0, lay.start - 1.5)); player.play();
  };
  $('trAll').onclick = () => {
    if (!state.file || $('trType').value === 'none') return;
    const type = $('trType').value, dur = +$('trDur').value;
    commit(P().clips.map((c, i) => (i === 0 ? c : { ...c, tin: { type, dur } })), { seek: player.currentTime, label: 'Transition on every cut' });
    refreshTrUI();
  };
  $('trClear').onclick = () => {
    if (!state.file) return;
    withStepClips(c => { const { tin, ...r } = c; return r; }, 'Removed all transitions');
  };
  const efSet = () => { const type = $('efType').value; P().endFade = type === 'none' ? null : { type, dur: +$('efDur').value }; $('efDurV').textContent = (+$('efDur').value).toFixed(1) + ' s'; changed(); };
  $('efType').onchange = () => withStep('End fade', efSet);
  $('efDur').oninput = efSet;
  // speed
  const setSpeed = (v, all) => {
    if (!state.file) return;
    v = Math.min(4, Math.max(0.25, Math.round(v * 100) / 100));
    if (!Number.isFinite(v)) return;
    const h = trClip(); if (!h) return;
    const fix = c => { if (isCard(c)) return c; const n = { ...c }; if (v === 1) delete n.speed; else n.speed = v; return n; };
    const clips = P().clips.map((c, i) => (all || i === h.i ? fix(c) : c));
    const start = K.layout(clips)[h.i].start;
    commit(clips, { seek: start + 0.02, label: all ? `Speed ${v}× on every clip` : `Speed ${v}×` });
    refreshTrUI();
  };
  document.querySelectorAll('#spBtns button').forEach(b => b.onclick = () => setSpeed(+b.dataset.sp, false));
  $('spApply').onclick = () => setSpeed(parseFloat($('spCustom').value), false);
  $('spCustom').addEventListener('keydown', e => { if (e.key === 'Enter') setSpeed(parseFloat($('spCustom').value), false); });
  $('spAll').onclick = () => setSpeed(parseFloat($('spCustom').value) || 1, true);
  // looks
  $('fxPreset').onchange = () => {
    const k = $('fxPreset').value;
    withClip(c => { if (k === 'none') delete c.fx; else { const { label, ...v } = TR.PRESETS[k]; c.fx = { preset: k, ...v }; } return c; }, 'Look: ' + TR.PRESETS[k].label);
  };
  const slide = (id, key) => $(id).addEventListener('input', () => {
    const h = trClip(); if (!h) return;
    h.c.fx = { ...(h.c.fx || {}), preset: 'custom', [key]: +$(id).value };
    $('fxPreset').value = 'none'; changed();
  });
  slide('fxBright', 'bright'); slide('fxContrast', 'contrast'); slide('fxSat', 'sat'); slide('fxBlur', 'blur');
  $('fxReset').onclick = () => withClip(c => { delete c.fx; return c; }, 'Reset look');
  $('fxAll').onclick = () => {
    const h = trClip(); if (!h) return;
    const fx = h.c.fx ? JSON.stringify(h.c.fx) : null;
    commit(P().clips.map(c => { const n = { ...c }; if (fx) n.fx = JSON.parse(fx); else delete n.fx; return n; }), { seek: player.currentTime, label: 'Look on every clip' });
    refreshTrUI();
  };
}
function withStepClips(fn, label) {
  commit(P().clips.map(c => fn({ ...c })), { seek: player.currentTime, label });
  refreshTrUI();
}

// ---- highlight tools ----
function bindMarks() {
  const tools = document.querySelectorAll('#hlTools [data-tool]');
  const hints = {
    arrow: 'Drag from the tail to the point of the arrow.', pen: 'Hold and draw freely, like a highlighter pen.',
    box: 'Drag a rectangle around what you want to point out.', oval: 'Drag an oval around what you want to point out.',
    spot: 'Drag over the part to keep bright; the rest of the picture is darkened.', zoom: 'Click the centre of the area to zoom into.',
    ripple: 'Click where the mouse click should show.', sticker: 'Click where the sticker should go.',
  };
  const setTool = t => {
    state.tool = t || null;
    tools.forEach(b => b.classList.toggle('active', b.dataset.tool === t));
    $('hlHint').textContent = t ? hints[t] + ' It appears at the playhead.' : 'Pick a tool above, then drag on the preview.';
    if (t) setChip(`Drawing tool: ${M.NAMES[t]}. ${hints[t]} (Esc to stop)`, 'ok');
    else if (state.drawChip) setChip('Drawing stopped. Drag a drawing in the preview to move it.', '');
    state.drawChip = !!t;
    canvas.style.cursor = t ? 'crosshair' : '';
  };
  tools.forEach(b => b.onclick = () => { if (!state.file) { $('hlHint').textContent = 'Open a video (or start a slideshow) first.'; return; } setTool(state.tool === b.dataset.tool ? null : b.dataset.tool); });
  $('hlStop').onclick = () => setTool(null);
  ['arrow', 'pen', 'box', 'oval', 'spot', 'ripple', 'sticker', 'zoom'].forEach(t => { /* keep list for clarity */ });
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
  let cur = null;
  const pos = ev => { const r = canvas.getBoundingClientRect(); const z = state.zt || { s: 1, tx: 0, ty: 0 }; return [clamp(((ev.clientX - r.left) * canvas.width / r.width - z.tx) / z.s / canvas.width, 0, 1), clamp(((ev.clientY - r.top) * canvas.height / r.height - z.ty) / z.s / canvas.height, 0, 1)]; };
  // keep the browser from selecting text or starting its own drag while drawing / moving
  canvas.draggable = false;
  ['dragstart', 'selectstart'].forEach(n => canvas.addEventListener(n, e => e.preventDefault()));
  canvas.addEventListener('mousedown', e => { if (state.file) e.preventDefault(); });
  canvas.addEventListener('pointerdown', ev => {
    if (!state.tool || !state.file || ev.button > 0) return;
    ev.preventDefault();
    player.pause();
    const [x, y] = pos(ev), type = state.tool;
    const o = M.newMark(type, player.currentTime, Math.max(0.5, num('hlLen', 3)), { color: $('hlColor').value, width: num('hlWidth', 6), blink: $('hlBlink').checked, emoji: $('hlEmoji').value, scale: num('hlZoom', 2) });
    if (o.start >= state.duration - 0.05) o.start = Math.max(0, state.duration - o.len);
    o.live = true;
    if (type === 'arrow') { o.x1 = o.x2 = x; o.y1 = o.y2 = y; }
    else if (type === 'pen') o.pts = [[x, y]];
    else if (type === 'box' || type === 'oval' || type === 'spot') { o.x = x; o.y = y; o.w = 0; o.h = 0; }
    else { o.x = x; o.y = y; }
    cur = { o, x0: x, y0: y, pre: snapshot() };
    P().overlays.push(o);
    canvas.setPointerCapture(ev.pointerId);
    state.dirty = true;
  });
  canvas.addEventListener('pointermove', ev => {
    if (!cur) return;
    const [x, y] = pos(ev), o = cur.o;
    if (o.type === 'arrow') { o.x2 = x; o.y2 = y; }
    else if (o.type === 'pen') { const l = o.pts[o.pts.length - 1]; if (Math.hypot(x - l[0], y - l[1]) > 0.003) o.pts.push([x, y]); }
    else if (o.type === 'box' || o.type === 'oval' || o.type === 'spot') { o.x = Math.min(x, cur.x0); o.y = Math.min(y, cur.y0); o.w = Math.abs(x - cur.x0); o.h = Math.abs(y - cur.y0); }
    else if (o.type === 'zoom' || o.type === 'ripple' || o.type === 'sticker') { o.x = x; o.y = y; }
    state.dirty = true;
  });
  const end = () => {
    if (!cur) return;
    const c = cur; cur = null; const o = c.o;
    delete o.live;
    const tiny = (o.type === 'arrow' && Math.hypot(o.x2 - o.x1, o.y2 - o.y1) < 0.02)
      || ((o.type === 'box' || o.type === 'oval' || o.type === 'spot') && (o.w < 0.01 || o.h < 0.01));
    if (o.type === 'pen' && o.pts.length < 2) o.pts.push([o.pts[0][0] + 0.001, o.pts[0][1]]);
    if (tiny) { P().overlays = P().overlays.filter(q => q !== o); state.dirty = true; return; }
    state.hist.items[state.hist.pos].snap = c.pre;
    histPush(`Added ${o.name.toLowerCase()}`);
    state.selOv = o.id;
    updateUndoButtons(); histSaveSoon(); changed(); renderOverlays();
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  window.addEventListener('keydown', e => { if (e.key === 'Escape' && state.tool) setTool(null); });

  // editing the selected mark
  const live = (id, fn, ev = 'input') => $(id).addEventListener(ev, () => { const o = ovById(state.selOv); if (!o) return; fn(o, $(id)); changed(); renderOverlays(); });
  live('hsStart', (o, e) => { o.start = Math.max(0, num('hsStart', o.start)); }, 'change');
  live('hsLen', (o, e) => { o.len = Math.max(0.2, num('hsLen', o.len)); }, 'change');
  live('hsColor', (o, e) => { o.color = e.value; });
  live('hsWidth', (o, e) => { o.width = num('hsWidth', 6); });
  live('hsOpacity', (o, e) => { o.opacity = num('hsOpacity', 100) / 100; });
  live('hsBlink', (o, e) => { o.blink = e.checked; }, 'change');
  live('hsFill', (o, e) => { o.fill = e.checked; }, 'change');
  live('hsScale', (o, e) => { o.scale = clamp(num('hsScale', 2), 1.2, 6); });
  live('hsSize', (o, e) => { o.size = num('hsSize', 7) / 100; });
  live('hsDim', (o, e) => { o.dim = num('hsDim', 65) / 100; });
  live('hsSpotShape', (o, e) => { o.shape = e.value; }, 'change');
  $('hsNow').onclick = () => { const o = ovById(state.selOv); if (o) { o.start = player.currentTime; changed(); renderOverlays(); } };
  $('hsToEnd').onclick = () => { const o = ovById(state.selOv); if (o) { o.len = Math.max(0.2, state.duration - o.start); changed(); renderOverlays(); } };
  $('hsDel').onclick = () => { const o = ovById(state.selOv); if (o) withStep(`Deleted ${o.name.toLowerCase()}`, () => { P().overlays = P().overlays.filter(x => x !== o); state.selOv = null; }); };
}
// refresh the list text without rebuilding the field being typed in
function renderOverlaysSoft() { renderOverlays(); }

function bindCards() {
  Object.keys(FONTS).forEach(f => $('cdFont').add(new Option(f, f)));
  $('cardAdd').onclick = () => {
    if (!state.file) { note('Open a video first.'); return; }
    const T = player.currentTime, clip = newCardClip(newCard(), 3);
    const r = K.insertAt(P().clips, T, clip);
    commit(r.clips, { seek: K.layout(r.clips)[r.at].start, label: 'Added title card' });
    setChip('Title card added. Change it below, or in the card box.', 'ok');
  };
  // change many cards at once (one undoable step)
  const bulk = (mapFn, label, setMsg) => {
    if (!state.file) { note('Open a project first.'); return; }
    const scope = $('bulkScope').value, T = player.currentTime, lay = K.layout(P().clips);
    let n = 0, skipped = 0;
    const out = P().clips.map((c, i) => {
      if (!isCard(c)) return c;
      const isSlide = c.card.bg.kind === 'image';
      const pos = lay[i].start;
      const hit = scope === 'cards' || (isSlide && (scope === 'slides' || (scope === 'after' && pos >= T - 0.01) || (scope === 'before' && pos < T - 0.01)));
      if (!hit) return c;
      const r = mapFn(c);
      if (!r) { skipped++; return c; }
      n++;
      return r;
    });
    if (!n) { $('bulkMsg').textContent = skipped ? 'Those cards were split, so change them one by one.' : 'No matching cards found.'; return; }
    commit(out, { label: `${label} (${n})`, seek: T });
    $('bulkMsg').textContent = `Changed ${n} card${n > 1 ? 's' : ''}.` + (skipped ? ` ${skipped} split card(s) were skipped.` : '');
  };
  $('bulkTime').onclick = () => {
    const d = clamp(Number($('bulkSecs').value) || 5, 0.5, 600);
    bulk(c => ((c.in === 0 && Math.abs(c.out - c.card.dur) < 0.001 && sameGrp(c).length === 1) ? { ...c, out: d, card: { ...c.card, dur: d } } : null), `Set time to ${d} s`);
  };
  $('bulkLook').onclick = () => {
    const zoom = $('ssZoom').value, fade = Number($('ssFade').value), fit = $('ssFit').value;
    bulk(c => (c.card.bg.kind === 'image' ? { ...c, card: { ...c.card, zoom, fadeIn: fade, fadeOut: fade, bg: { ...c.card.bg, fit } } } : c), 'Applied zoom, fade and fit');
  };
  $('ssAdd').onclick = () => { if (state.file) $('ssInput').click(); else note('Open a video first.'); };
  $('ssInput').onchange = async e => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) return;
    const secs = Math.max(1, Number($('ssSecs').value) || 5);
    const imgs = await pickImages(files);
    if (!imgs.length) return;
    const list = imgs.map(im => newCardClip(newCard({ text: '', box: 0.45, zoom: $('ssZoom').value, fadeIn: Number($('ssFade').value), fadeOut: Number($('ssFade').value), bg: { kind: 'image', imgId: im.id, imgName: im.name, fit: $('ssFit').value } }), secs));
    const r = K.insertMany(P().clips, player.currentTime, list);
    commit(r.clips, { seek: K.layout(r.clips)[r.at].start, label: `Added ${list.length} picture${list.length > 1 ? 's' : ''}` });
    setChip(`Added ${list.length} picture${list.length > 1 ? 's' : ''} (${secs} s each)`, 'ok');
  };
  const on = (id, ev, fn) => { $(id)[ev] = fn; };
  on('cdText', 'oninput', e => setCard({ text: e.target.value }));
  on('cdFont', 'onchange', e => setCard({ font: e.target.value }));
  on('cdSize', 'oninput', e => setCard({ size: clamp(Number(e.target.value) || 8, 1, 30) }));
  on('cdPos', 'onchange', e => setCard({ pos: e.target.value }));
  on('cdColor', 'oninput', e => setCard({ color: e.target.value }));
  on('cdBold', 'onchange', e => setCard({ bold: e.target.checked }));
  on('cdOutline', 'onchange', e => setCard({ outline: e.target.checked }));
  on('cdBox', 'oninput', e => setCard({ box: Number(e.target.value) }));
  on('cdBg', 'onchange', e => setCard({}, { kind: e.target.value }));
  on('cdC1', 'oninput', e => setCard({}, { color: e.target.value }));
  on('cdC2', 'oninput', e => setCard({}, { color2: e.target.value }));
  on('cdFit', 'onchange', e => setCard({}, { fit: e.target.value }));
  on('cdZoom', 'onchange', e => setCard({ zoom: e.target.value }));
  on('cdFi', 'onchange', e => setCard({ fadeIn: Number(e.target.value) }));
  on('cdFo', 'onchange', e => setCard({ fadeOut: Number(e.target.value) }));
  $('cdPic').onclick = () => $('cdPicInput').click();
  $('cdPicInput').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const [im] = await pickImages([f]);
    if (im) setCard({}, { kind: 'image', imgId: im.id, imgName: im.name });
  };
  $('cdDur').onchange = e => {
    const c = curClip();
    if (!isCard(c)) return;
    const d = clamp(Number(e.target.value) || 3, 0.5, 600);
    if (sameGrp(c).length !== 1 || c.in !== 0) return;
    commit(P().clips.map(x => (x.id === c.id ? { ...x, out: d, card: { ...x.card, dur: d } } : x)), { label: `Changed card length to ${d} s`, seek: player.currentTime });
  };
}

// ------------------------------------------------------------------ timeline editing

function snapshot() {
  const p = P();
  return JSON.stringify({ clips: p.clips, cues: p.captions.cues, aud: p.audio.clips, ov: p.overlays, gr: p.groups, ef: p.endFade, sources: p.sources });
}

// ---- history: every timeline edit is a step you can jump back to; checkpoints are named steps ----
const fmtClock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function histFresh(label) { state.hist = { items: [{ label, t: Date.now(), snap: snapshot() }], pos: 0, checks: [] }; }
function histPush(label) {
  const h = state.hist;
  h.items.length = h.pos + 1;
  h.items.push({ label, t: Date.now(), snap: snapshot() });
  while (h.items.length > MAX_HIST) h.items.shift();
  h.pos = h.items.length - 1;
}
let histTimer = null;
function histSaveSoon() {
  clearTimeout(histTimer);
  histTimer = setTimeout(() => { const k = projKey(); if (k) histPut(k, histForSave()); }, 600);
}
function histForSave() {
  const h = state.hist;
  if (h.items[h.pos]) h.items[h.pos].snap = snapshot(); // the step we are on always holds the latest captions etc.
  return { items: h.items, pos: h.pos, checks: h.checks };
}
function updateUndoButtons() {
  const h = state.hist;
  $('btnUndo').disabled = h.pos <= 0;
  $('btnRedo').disabled = h.pos >= h.items.length - 1;
  $('btnUndo').title = h.pos > 0 ? `Undo: ${h.items[h.pos].label} (Ctrl+Z)` : 'Nothing to undo';
  $('btnRedo').title = h.pos < h.items.length - 1 ? `Redo: ${h.items[h.pos + 1].label} (Ctrl+Y)` : 'Nothing to redo';
  renderHistory();
}
function renderHistory() {
  const h = state.hist, list = $('histList'), cps = $('cpList');
  list.textContent = '';
  h.items.forEach((it, i) => {
    const r = document.createElement('div');
    r.className = 'hrow' + (i === h.pos ? ' cur' : i > h.pos ? ' future' : '');
    r.innerHTML = '<span class="n"></span><span class="l"></span><span class="t"></span>';
    r.children[0].textContent = i + 1;
    r.children[1].textContent = it.label;
    r.children[2].textContent = fmtClock(it.t);
    r.title = i === h.pos ? 'You are here' : 'Go back to this step';
    r.onclick = () => jumpTo(i);
    list.appendChild(r);
  });
  const cur = list.querySelector('.cur');
  if (cur) list.scrollTop = cur.offsetTop - list.clientHeight / 2;
  cps.textContent = '';
  h.checks.forEach((c, i) => {
    const r = document.createElement('div');
    r.className = 'hrow';
    r.innerHTML = '<span class="l"></span><span class="t"></span><button>Go back here</button><button class="danger" title="Delete this checkpoint">✕</button>';
    r.children[0].textContent = '★ ' + c.name;
    r.children[1].textContent = fmtClock(c.t);
    r.children[2].onclick = () => goSnapshot(c.snap, `Went back to checkpoint “${c.name}”`);
    r.children[3].onclick = () => { h.checks.splice(i, 1); renderHistory(); histSaveSoon(); };
    cps.appendChild(r);
  });
}
function applySnapshot(str) {
  const d = JSON.parse(str), p = P();
  p.clips = d.clips; p.captions.cues = d.cues; p.audio.clips = d.aud; p.overlays = d.ov || []; p.groups = d.gr || []; p.endFade = d.ef || null;
  // sources only ever grow, so keep any that were added since (their clips may come back later)
  const have = new Set(p.sources.map(x => x.id));
  d.sources.forEach(x => { if (!have.has(x.id)) p.sources.push(x); });
  state.cutStart = null;
  recalc();
  renderCues();
  renderOverlays();
  audioUI.refresh();
  audioUI.resync();
  player.seek(Math.min(player.currentTime, state.duration));
  changed();
  updateUndoButtons();
  histSaveSoon();
}
function jumpTo(i) {
  const h = state.hist;
  if (state.exporting || i === h.pos || i < 0 || i >= h.items.length) return;
  player.pause();
  h.items[h.pos].snap = snapshot();
  h.pos = i;
  applySnapshot(h.items[i].snap);
}
const undo = () => jumpTo(state.hist.pos - 1);
const redo = () => jumpTo(state.hist.pos + 1);
// go to a stored state as a new step (used by checkpoints), so it can be undone too
function goSnapshot(snap, label) {
  if (state.exporting) return;
  player.pause();
  state.hist.items[state.hist.pos].snap = snapshot();
  applySnapshot(snap);
  histPush(label);
  updateUndoButtons();
  histSaveSoon();
}

// Apply a new list of clips: captions and added voices move with their clips; the step is added to the history.
function commit(newClips, opts = {}) {
  if (state.exporting) return;
  const p = P(), old = p.clips;
  player.pause();
  state.hist.items[state.hist.pos].snap = snapshot();
  const T = K.total(newClips);
  const cr = K.remapItems(old, newClips, p.captions.cues, c => c.start, c => c.end - c.start, (c, s, l) => { c.start = s; c.end = Math.min(T, s + l); });
  const ar = K.remapItems(old, newClips, p.audio.clips, c => c.start, c => c.dur, (c, s) => { c.start = s; });
  const ovr = K.remapItems(old, newClips, p.overlays, o => o.start, o => o.len, (o, st, l) => { o.start = st; o.len = Math.max(0.2, Math.min(l, T - st)); });
  p.overlays = ovr.items;
  p.clips = newClips;
  p.captions.cues = cr.items;
  p.audio.clips = ar.items;
  state.cutStart = null;
  const keep = opts.seek !== undefined ? opts.seek : player.currentTime;
  recalc();
  renderCues();
  audioUI.refresh();
  audioUI.resync();
  player.seek(clamp(keep, 0, state.duration));
  changed();
  histPush(opts.label || 'Edit');
  updateUndoButtons();
  histSaveSoon();
  renderOverlays();
  const lost = cr.dropped + ar.dropped + ovr.dropped;
  if (lost) setChip(`${cr.dropped ? cr.dropped + ' caption' + (cr.dropped > 1 ? 's' : '') : ''}${cr.dropped && ar.dropped ? ' and ' : ''}${ar.dropped ? ar.dropped + ' added voice' + (ar.dropped > 1 ? 's' : '') : ''}${ovr.dropped ? (cr.dropped || ar.dropped ? ' and ' : '') + ovr.dropped + ' overlay' + (ovr.dropped > 1 ? 's' : '') : ''} on the removed part ${lost > 1 ? 'were' : 'was'} removed too. Undo brings ${lost > 1 ? 'them' : 'it'} back.`, 'warn');
}

function renderTimeline() {
  renderLanes();
  const tl = $('tl');
  tl.querySelectorAll('.clipblk,.pend').forEach(n => n.remove());
  const d = state.duration;
  if (!d || !state.file) return;
  K.layout(P().clips).forEach(c => {
    const el = document.createElement('div');
    const card = isCard(c), miss = !card && !state.sources.has(c.src);
    el.className = `clipblk ${card ? 'cc' : 'c' + srcColor(c.src)}${miss ? ' miss' : ''}`;
    el.style.left = (c.start / d * 100) + '%';
    el.style.width = (c.length / d * 100) + '%';
    const nm = card ? (String(c.card.text || '').split('\n')[0].slice(0, 22) || c.card.bg.imgName || 'Card') : srcName(c.src);
    el.textContent = `${card ? '▣ ' : ''}${nm}${c.speed && c.speed !== 1 ? ' · ' + c.speed + '×' : ''} · ${fmtTime(c.length, false)}`;
    el.title = card ? 'Title card / picture' : `${srcName(c.src)}: ${fmtTime(c.in, false)} → ${fmtTime(c.out, false)} of the original`;
    tl.appendChild(el);
  });
  if (state.cutStart !== null) {
    const m = document.createElement('div');
    m.className = 'pend';
    m.style.left = (state.cutStart / d * 100) + '%';
    tl.appendChild(m);
  }
  state.lastSel = -2;
}

function note(msg) { setChip(msg, 'warn'); }

function doSplit() {
  if (!state.file) return;
  const r = K.splitAt(P().clips, player.currentTime);
  if (r.clips.length === P().clips.length) { note('Move the playhead into the middle of a clip, then split.'); return; }
  commit(r.clips, { seek: K.layout(r.clips)[r.at].start, label: `Split at ${fmtTime(player.currentTime, false)}` });
}
function doDelete() {
  if (!state.file) return;
  const i = curIdx();
  const out = K.deleteClip(P().clips, i);
  if (!out) { note('This is the only clip, so it cannot be deleted.'); return; }
  const start = K.layout(P().clips)[i].start;
  commit(out, { seek: Math.min(start, K.total(out)), label: `Deleted clip ${i + 1}` });
}
function doMove(dir) {
  if (!state.file) return;
  const i = curIdx(), lay = K.layout(P().clips);
  const out = K.moveClip(P().clips, i, dir);
  if (!out) { note(dir < 0 ? 'This clip is already first.' : 'This clip is already last.'); return; }
  const local = player.currentTime - lay[i].start;
  commit(out, { seek: K.layout(out)[i + dir].start + local, label: `Moved clip ${i + 1} ${dir < 0 ? 'earlier' : 'later'}` });
}
function setIn() {
  if (!state.file) return;
  const r = K.trimStartAt(P().clips, player.currentTime);
  if (!r) { note('Put the playhead inside a clip (not at its very edge), then press I.'); return; }
  commit(r.clips, { seek: K.layout(r.clips)[r.i].start, label: `Trimmed start of clip ${r.i + 1}` });
}
function setOut() {
  if (!state.file) return;
  const T = player.currentTime;
  const r = K.trimEndAt(P().clips, T);
  if (!r) { note('Put the playhead inside a clip (not at its very edge), then press O.'); return; }
  commit(r.clips, { seek: T, label: `Trimmed end of clip ${r.i + 1}` });
}
function cutStart() {
  if (!state.file) return;
  state.cutStart = player.currentTime;
  recalc();
}
function cutEnd() {
  if (!state.file || state.cutStart === null) return;
  const a = state.cutStart, b = player.currentTime;
  const out = K.removeRange(P().clips, a, b);
  if (!out) { state.cutStart = null; recalc(); note('That section is too short or would remove everything.'); return; }
  commit(out, { seek: Math.min(a, b), label: `Removed ${fmtTime(Math.min(a, b), false)} to ${fmtTime(Math.max(a, b), false)}` });
}

function bindTimeline() {
  const tl = $('tl');
  const at = e => { const r = tl.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1) * state.duration; };
  let down = false;
  tl.addEventListener('pointerdown', e => { if (!state.file) return; down = true; tl.setPointerCapture(e.pointerId); seekTo(at(e)); });
  tl.addEventListener('pointermove', e => { if (down) seekTo(at(e)); });
  const up = () => { down = false; };
  tl.addEventListener('pointerup', up); tl.addEventListener('pointercancel', up);
  $('btnSplit').onclick = doSplit;
  $('btnDelClip').onclick = doDelete;
  $('btnMoveL').onclick = () => doMove(-1);
  $('btnMoveR').onclick = () => doMove(1);
  $('btnUndo').onclick = undo;
  $('btnRedo').onclick = redo;
  $('cpSave').onclick = () => {
    if (!state.file) { note('Open a video first.'); return; }
    const name = $('cpName').value.trim() || `Checkpoint ${state.hist.checks.length + 1}`;
    state.hist.checks.unshift({ id: K.uid(), name, t: Date.now(), snap: snapshot() });
    $('cpName').value = '';
    renderHistory(); histSaveSoon();
  };
  $('btnInsert').onclick = () => { if (state.file) $('insInput').click(); else note('Open your main video first.'); };
  $('insInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; addVideoFile(f); };
}

// ------------------------------------------------------------------ format tab

function initFormat() {
  const sel = $('fmtPreset');
  Object.entries(PRESETS).forEach(([k, v]) => sel.add(new Option(v.label, k)));
}
function updateFormatUI() {
  const f = P().format;
  $('fmtPreset').value = f.preset;
  $('fmtFit').value = f.fit;
  $('fmtBg').value = f.bg;
  $('fmtColor').value = f.color;
  $('fmtCropX').value = f.cropX;
  $('fmtGuides').checked = !!f.guides;
  $('fmtBgRow').hidden = f.fit === 'fill';
  $('fmtColorRow').hidden = f.bg !== 'color';
  $('fmtCropRow').hidden = f.fit !== 'fill';
}
function bindFormat() {
  const f = () => P().format;
  $('fmtPreset').onchange = e => { f().preset = e.target.value; layoutCanvas(); updateFormatUI(); updateExportInfo(); changed(); };
  $('fmtFit').onchange = e => { f().fit = e.target.value; updateFormatUI(); changed(); };
  $('fmtBg').onchange = e => { f().bg = e.target.value; updateFormatUI(); changed(); };
  $('fmtColor').oninput = e => { f().color = e.target.value; changed(); };
  $('fmtCropX').oninput = e => { f().cropX = Number(e.target.value); changed(); };
  $('fmtGuides').onchange = e => { f().guides = e.target.checked; changed(); };
}

// ------------------------------------------------------------------ watermark tab

function initWatermarkUI() {
  Object.keys(FONTS).forEach(k => { $('wmFont').add(new Option(k, k)); $('capFont').add(new Option(k, k)); });
  const g = $('wmPos');
  [0.1, 0.5, 0.9].forEach(py => [0.12, 0.5, 0.88].forEach(px => {
    const b = document.createElement('button');
    b.textContent = '●';
    b.title = 'Move the watermark here';
    b.onclick = () => { const w = selectedWm(); if (!w) return; w.x = px; w.y = py === 0.1 ? 0.08 : py === 0.9 ? 0.93 : 0.5; saveLibrary(); state.dirty = true; };
    g.appendChild(b);
  }));
}
function refreshWmSelect() {
  const sel = $('wmSelect');
  sel.textContent = '';
  state.library.forEach(w => sel.add(new Option(`${w.type === 'image' ? '🖼 ' : '🅣 '}${w.name}`, w.id)));
  if (!selectedWm() && state.library.length) P().wm.id = state.library[0].id;
  sel.value = P().wm.id || '';
  $('wmEnabled').checked = P().wm.enabled;
  syncResources();
  loadWmEditor();
}
function loadWmEditor() {
  const w = selectedWm();
  $('wmEditor').hidden = !w;
  if (!w) return;
  $('wmName').value = w.name;
  $('wmTextBox').hidden = w.type !== 'text';
  $('wmImageBox').hidden = w.type !== 'image';
  $('wmText').value = w.text;
  $('wmFont').value = w.font;
  $('wmBold').checked = !!w.bold;
  $('wmColor').value = w.color;
  $('wmOutline').checked = !!w.outline;
  $('wmOutlineColor').value = w.outlineColor;
  $('wmShadow').checked = !!w.shadow;
  $('wmSize').value = w.size;
  $('wmOpacity').value = w.opacity;
  $('wmRot').value = w.rot;
}
function editWm(fn, rerenderList = false) {
  const w = selectedWm();
  if (!w) return;
  fn(w);
  saveLibrary();
  if (rerenderList) refreshWmSelect(); else syncResources();
  state.dirty = true;
}
function bindWatermark() {
  $('wmEnabled').onchange = e => { P().wm.enabled = e.target.checked; if (e.target.checked && !selectedWm()) refreshWmSelect(); changed(); };
  $('wmSelect').onchange = e => { P().wm.id = e.target.value; syncResources(); loadWmEditor(); changed(); };
  $('wmNewText').onclick = () => { const w = newTextWm('Text ' + (state.library.length + 1)); state.library.push(w); P().wm.id = w.id; P().wm.enabled = true; saveLibrary(); refreshWmSelect(); changed(); };
  $('wmNewImage').onclick = () => $('wmImageInput').click();
  $('wmReplaceImage').onclick = () => { $('wmImageInput').dataset.replace = '1'; $('wmImageInput').click(); };
  $('wmImageInput').onchange = async e => {
    const f = e.target.files[0];
    const replace = e.target.dataset.replace === '1';
    e.target.value = ''; e.target.dataset.replace = '';
    if (!f) return;
    const data = await shrinkImage(f, 600);
    if (replace && selectedWm()) editWm(w => { w.imgData = data; w.type = 'image'; }, true);
    else {
      const w = newImageWm(fileBase(f.name), data);
      state.library.push(w); P().wm.id = w.id; P().wm.enabled = true;
      saveLibrary(); refreshWmSelect(); changed();
    }
  };
  $('wmDup').onclick = () => { const w = selectedWm(); if (!w) return; const c = { ...w, id: uid(), name: w.name + ' copy' }; state.library.push(c); P().wm.id = c.id; saveLibrary(); refreshWmSelect(); changed(); };
  $('wmDel').onclick = () => {
    const w = selectedWm();
    if (!w || !confirm(`Delete the watermark “${w.name}”?`)) return;
    state.library = state.library.filter(x => x.id !== w.id);
    if (!state.library.length) state.library.push(newTextWm('My text watermark'));
    P().wm.id = state.library[0].id;
    saveLibrary(); refreshWmSelect(); changed();
  };
  $('wmName').oninput = e => editWm(w => { w.name = e.target.value; });
  $('wmName').onchange = () => refreshWmSelect();
  $('wmText').oninput = e => editWm(w => { w.text = e.target.value; });
  $('wmFont').onchange = e => editWm(w => { w.font = e.target.value; });
  $('wmBold').onchange = e => editWm(w => { w.bold = e.target.checked; });
  $('wmColor').oninput = e => editWm(w => { w.color = e.target.value; });
  $('wmOutline').onchange = e => editWm(w => { w.outline = e.target.checked; });
  $('wmOutlineColor').oninput = e => editWm(w => { w.outlineColor = e.target.value; });
  $('wmShadow').onchange = e => editWm(w => { w.shadow = e.target.checked; });
  $('wmSize').oninput = e => editWm(w => { w.size = Number(e.target.value); });
  $('wmOpacity').oninput = e => editWm(w => { w.opacity = Number(e.target.value); });
  $('wmRot').oninput = e => editWm(w => { w.rot = Number(e.target.value); });

  // drag the watermark on the preview
  let drag = false;
  const rel = e => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
  const hit = p => { const w = selectedWm(); return w && P().wm.enabled && Math.abs(p.x - w.x) < 0.14 && Math.abs(p.y - w.y) < 0.1; };
  canvas.addEventListener('pointerdown', e => {
    const p = rel(e);
    if (hit(p)) { drag = true; canvas.setPointerCapture(e.pointerId); e.preventDefault(); }
  });
  canvas.addEventListener('pointermove', e => {
    const p = rel(e);
    if (drag) {
      const w = selectedWm();
      w.x = clamp(p.x, 0, 1); w.y = clamp(p.y, 0, 1);
      state.dirty = true;
    } else canvas.style.cursor = hit(p) ? 'move' : 'default';
  });
  const end = e => { if (drag) { drag = false; saveLibrary(); try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ } } };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('click', e => { if (!hit(rel(e))) togglePlay(); });
}

async function shrinkImage(file, maxDim) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

// ------------------------------------------------------------------ captions tab

function updateCaptionUI() {
  const c = P().captions, s = c.style;
  $('capEnabled').checked = c.enabled;
  $('capScript').value = c.script;
  $('capFont').value = s.font;
  $('capSize').value = s.size;
  $('capPos').value = s.pos;
  $('capMargin').value = s.margin;
  $('capColor').value = s.color;
  $('capBold').checked = !!s.bold;
  $('capOutline').checked = !!s.outline;
  $('capBg').value = s.bgOpacity;
  renderCues();
}

function renderCues() {
  const list = $('cueList');
  list.textContent = '';
  state.lastCue = -2;
  P().captions.cues.forEach((c, i) => {
    const d = document.createElement('div');
    d.className = 'cue';
    d.dataset.i = i;
    d.innerHTML = '<div class="head"><span class="n" title="Jump to this caption"></span>' +
      '<input class="t s" title="Start time"><input class="t e" title="End time">' +
      '<button data-a="ns" title="Set START to the current video time">⏱ start</button>' +
      '<button data-a="ne" title="Set END to the current video time">⏱ end</button>' +
      '<button data-a="del" class="danger" title="Delete this caption">✕</button></div><textarea rows="1"></textarea>';
    d.querySelector('.n').textContent = '#' + (i + 1);
    d.querySelector('.s').value = fmtTime(c.start);
    d.querySelector('.e').value = fmtTime(c.end);
    const ta = d.querySelector('textarea');
    ta.value = c.text;
    ta.rows = c.text.length > 40 || c.text.includes('\n') ? 2 : 1;
    list.appendChild(d);
  });
}

function bindCaptions() {
  const c = () => P().captions, s = () => P().captions.style;
  $('capEnabled').onchange = e => { c().enabled = e.target.checked; changed(); };
  $('capScript').oninput = e => { c().script = e.target.value; changed(false); };
  $('capFont').onchange = e => { s().font = e.target.value; changed(); };
  $('capSize').oninput = e => { s().size = Number(e.target.value); changed(); };
  $('capPos').onchange = e => { s().pos = e.target.value; changed(); };
  $('capMargin').oninput = e => { s().margin = Number(e.target.value); changed(); };
  $('capColor').oninput = e => { s().color = e.target.value; changed(); };
  $('capBold').onchange = e => { s().bold = e.target.checked; changed(); };
  $('capOutline').onchange = e => { s().outline = e.target.checked; changed(); };
  $('capBg').oninput = e => { s().bgOpacity = Number(e.target.value); changed(); };

  $('capMake').onclick = () => {
    if (!state.file) { alert('Open a video first, so the captions can be timed to it.'); return; }
    const text = $('capScript').value;
    if (!text.trim()) { alert('Paste your caption text in the box first.'); return; }
    if (c().cues.length && !confirm('Replace the existing captions with new ones from this text?')) return;
    const { cues, mode } = cuesFromText(text, [{ s: 0, e: state.duration }], { maxChars: Number($('capMax').value) || 42 });
    if (!cues.length) { alert('No captions could be made from that text.'); return; }
    c().cues = cues;
    renderCues(); changed();
    $('capHelp').textContent = ({
      auto: `Made ${cues.length} captions, spread evenly by length across your video. For exact timing, use Tap-to-sync, or edit the times below.`,
      timestamps: `Made ${cues.length} captions using the times at the start of your lines.`,
      srt: `Imported ${cues.length} captions from SRT text.`,
    })[mode] || '';
  };

  $('capAdd').onclick = () => {
    if (!state.file) return;
    const t = player.currentTime;
    c().cues.push({ start: t, end: Math.min(state.duration, t + 3), text: 'New caption' });
    c().cues.sort((a, b) => a.start - b.start);
    renderCues(); changed();
  };
  $('capClear').onclick = () => { if (c().cues.length && confirm('Delete all captions?')) { c().cues = []; stopSync(); renderCues(); changed(); } };
  $('capShiftBtn').onclick = () => {
    const d = Number($('capShift').value) || 0;
    c().cues.forEach(q => { q.start = Math.max(0, q.start + d); q.end = Math.max(0, q.end + d); });
    renderCues(); changed();
  };
  $('capExport').onclick = () => {
    if (!c().cues.length) return;
    download(new Blob([toSRT(c().cues)], { type: 'text/plain' }), (state.file ? fileBase(state.file.name) : 'captions') + '.srt');
  };
  $('capImport').onclick = () => $('srtInput').click();
  $('srtInput').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    const cues = parseSRT(await f.text());
    if (!cues.length) { alert('That file does not look like an SRT caption file.'); return; }
    c().cues = cues; renderCues(); changed();
  };

  const list = $('cueList');
  list.addEventListener('input', e => {
    const row = e.target.closest('.cue'); if (!row) return;
    const cue = c().cues[Number(row.dataset.i)];
    if (e.target.tagName === 'TEXTAREA') { cue.text = e.target.value; changed(); }
  });
  list.addEventListener('change', e => {
    const row = e.target.closest('.cue'); if (!row) return;
    const cue = c().cues[Number(row.dataset.i)];
    if (e.target.classList.contains('s') || e.target.classList.contains('e')) {
      const v = parseTime(e.target.value);
      const isS = e.target.classList.contains('s');
      if (isNaN(v)) e.target.value = fmtTime(isS ? cue.start : cue.end);
      else { if (isS) cue.start = v; else cue.end = v; e.target.value = fmtTime(v); changed(); }
    }
  });
  list.addEventListener('click', e => {
    const row = e.target.closest('.cue'); if (!row) return;
    const i = Number(row.dataset.i), cue = c().cues[i];
    if (e.target.classList.contains('n')) seekTo(cue.start + 0.01);
    const a = e.target.dataset && e.target.dataset.a;
    if (a === 'ns') { cue.start = player.currentTime; row.querySelector('.s').value = fmtTime(cue.start); changed(); }
    if (a === 'ne') { cue.end = player.currentTime; row.querySelector('.e').value = fmtTime(cue.end); changed(); }
    if (a === 'del') { c().cues.splice(i, 1); renderCues(); changed(); }
  });

  $('capSync').onclick = () => (state.sync.on ? stopSync() : startSync());
}

// Tap-to-sync: play the video and press Enter when each line starts.
function startSync() {
  if (!state.file) { alert('Open a video first.'); return; }
  if (!P().captions.cues.length) { alert('First paste your text and press “Make captions from this text”.'); return; }
  state.sync = { on: true, i: 0 };
  seekTo(0);
  $('capSync').textContent = 'Stop tap-sync';
  updateSyncBanner();
  player.play();
}
function stopSync() {
  state.sync.on = false;
  $('capSync').textContent = 'Tap-to-sync';
  $('syncBanner').hidden = true;
  player.pause();
  renderCues(); changed();
}
function updateSyncBanner() {
  const b = $('syncBanner'), cues = P().captions.cues, i = state.sync.i;
  b.hidden = false;
  if (i < cues.length) b.textContent = `Press ENTER when this line starts (${i + 1}/${cues.length}):  “${cues[i].text}”   ·  Backspace = undo · Esc = stop`;
  else b.textContent = 'Press ENTER once more where the last caption ends (or Esc to finish).';
}
function syncTap() {
  const cues = P().captions.cues, i = state.sync.i, t = Math.max(0, player.currentTime - SYNC_LEAD);
  if (i < cues.length) {
    cues[i].start = t;
    if (i > 0) cues[i - 1].end = t;
    state.sync.i++;
    updateSyncBanner();
    state.dirty = true;
  } else {
    cues[cues.length - 1].end = player.currentTime;
    stopSync();
  }
}
function syncUndo() {
  if (state.sync.i > 0) { state.sync.i--; updateSyncBanner(); }
}

// ------------------------------------------------------------------ export tab

const BPP = { small: 1.0, standard: 1.9, high: 3.6 }; // bits per pixel per second

function currentOutSize() {
  const p0 = srcProbe(refSrcId());
  const pr = p0 && p0.ok ? p0.video : null;
  if (pr) return outputSize(P().format.preset, pr.dispW, pr.dispH);
  return dims();
}
function currentBitrate(w, h) {
  return Math.max(800000, w * h * (BPP[P().export.quality] || BPP.standard));
}
function updateExportInfo() {
  if (!state.file) { $('expInfo').textContent = 'Open a video to see the export details.'; return; }
  const { w, h } = currentOutSize();
  const dur = state.duration;
  const mb = (currentBitrate(w, h) + 128000) * dur / 8 / 1048576;
  const base = `Output ${w}×${h} · length ${fmtTime(dur, false)} · about ${mb < 1000 ? mb.toFixed(0) + ' MB' : (mb / 1024).toFixed(1) + ' GB'}`;
  const p0 = srcProbe(firstSrcId());
  const notes = p0 && p0.ok && p0.notes.length ? ' · ' + p0.notes.join(' ') : '';
  $('expInfo').textContent = base + notes;
}
function bindExport() {
  const e = () => P().export;
  $('expQuality').onchange = ev => { e().quality = ev.target.value; updateExportInfo(); changed(false); };
  $('expFps').onchange = ev => { e().maxFps = ev.target.value; changed(false); };
  $('expAudio').onchange = ev => { e().audio = ev.target.checked; changed(false); };
  $('expDisk').onchange = ev => { e().disk = ev.target.checked; changed(false); };
  $('btnExport').onclick = () => runExport(false);
  $('btnBench').onclick = () => runExport(true);
  $('btnAudioOnly').onclick = runAudioOnly;
  $('btnCancel').onclick = () => { if (state.abort) state.abort.abort(); };
}
function limitSegments(segs, seconds) {
  const out = []; let left = seconds;
  for (const s of segs) {
    if (left <= 0) break;
    const d = Math.min(K.segDur(s), left);
    out.push({ ...s, e: s.s + d * (s.speed || 1) });
    left -= d;
  }
  return out;
}
function showResult(kind, html) {
  const r = $('expResult');
  r.hidden = false;
  r.className = 'result ' + kind;
  r.textContent = html;
}
const dur2 = s => (s >= 90 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`);

const audSig = a => (a ? [a.codec, a.sampleRate, a.channels, a.asc ? Array.from(a.asc).join(',') : ''].join('|') : '');
const segLen = segs => segs.reduce((a, x) => a + K.segDur(x), 0);

// Decide how the sound is handled: copied untouched (fast), or processed (noise removal, mixing…).
async function buildAudioPlan(segs, force = false) {
  const au = P().audio;
  if (!force && !P().export.audio) return { mode: 'none' };
  const inputs = audioUI.getOverlayInputs(segs);
  const wet = wetFor(au);
  const probes = [...new Set(segs.filter(x => x.kind !== 'card').map(x => x.probe))];
  const hasCard = segs.some(x => x.kind === 'card');
  const auds = probes.map(p => p.audio).filter(Boolean);
  const anyAudio = auds.length > 0;
  const sped = segs.some(x => x.speed && x.speed !== 1);
  const sameAAC = !hasCard && !sped && probes.every(p => p.audio && p.audio.isAAC) && new Set(probes.map(p => audSig(p.audio))).size === 1;
  const untouched = !sped && !au.clean && !au.level && !au.mute && au.origVol >= 0.999 && inputs.length === 0;
  const nch = audioChannels(segs, inputs.some(i => i.buffer.numberOfChannels > 1));
  const base = { nch, settings: { clean: au.clean, wet, level: au.level, origGain: au.mute ? 0 : au.origVol }, overlays: [] };
  if (!anyAudio && !inputs.length) return { mode: 'none' };
  if (untouched && sameAAC) return { mode: 'copy', ...base };
  for (const a of auds) {
    const ok = window.AudioDecoder
      ? await AudioDecoder.isConfigSupported({ codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.asc || undefined }).then(r => r.supported).catch(() => false)
      : false;
    if (!ok) return { mode: 'none', note: 'The sound of one of the videos uses a format this browser cannot read.' };
  }
  base.overlays = await prepareOverlays(inputs, nch, wet, Math.round(segLen(segs) * SR));
  return { mode: 'process', ...base };
}

// Is everything ready to export? Returns an error text, or '' when fine.
function exportProblem(needVideo) {
  if (!state.file) return 'Open a video first.';
  const miss = missingSources();
  if (miss.length) return `These videos are not open yet: ${miss.map(m => '“' + m.name + '”').join(', ')}. Use “Open it again” under the timeline.`;
  if (!state.segs.length) return 'Nothing to export: the timeline is empty.';
  for (const o of P().overlays) {
    if (o.type !== 'pip') continue;
    const pr = srcProbe(o.src);
    if (pr === undefined || pr === null) return `Still reading the inset video “${o.name}”… try again in a moment.`;
    if (!pr.ok) return `The inset video “${o.name}” cannot be exported. ${pr.reason}`;
  }
  for (const sg of state.segs) {
    if (sg.kind === 'card') continue;
    if (!sg.probe) return 'Still reading the video files… try again in a moment.';
    if (!sg.probe.ok) return `“${srcName(sg.src)}” cannot be exported. ${sg.probe.reason}`;
  }
  if (state.segs.some(x => x.kind !== 'card') && !refProbe(state.segs)) return 'Export needs at least one readable video (MP4, MOV, MKV or WebM).';
  return '';
}
const refProbe = segs => { const g = segs.find(x => x.kind !== 'card' && x.probe && x.probe.ok); return g ? g.probe : (srcProbe('s0') && srcProbe('s0').ok ? srcProbe('s0') : null); };

async function runAudioOnly() {
  if (state.exporting) return;
  const prob = exportProblem();
  if (prob) { showResult('err', prob); return; }
  const segs = state.segs;
  if (state.sync.on) stopSync();
  player.pause();
  let plan;
  try { plan = await buildAudioPlan(segs, true); } catch (e) { showResult('err', 'Could not prepare the sound: ' + (e && e.message ? e.message : e)); return; }
  if (plan.mode === 'none') { showResult('err', 'There is no sound to save. ' + (plan.note || 'This video has no sound track and no voices were added.')); return; }
  let fmt = $('expAudioFmt').value, note = '';
  if (fmt === 'm4a' && plan.mode !== 'copy' && !(await pickAudioCodec(plan.nch, false))) {
    fmt = 'wav';
    note = ' This browser cannot make AAC sound here, so a WAV file was saved instead.';
  }
  const total = segLen(segs);
  const name = fileBase(state.file.name) + '_audio.' + fmt;
  let handle = null, target = 'memory';
  if (P().export.disk && window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [fmt === 'wav' ? { description: 'WAV audio', accept: { 'audio/wav': ['.wav'] } } : { description: 'M4A audio', accept: { 'audio/mp4': ['.m4a'] } }] });
      target = 'file';
    } catch (err) { if (err && err.name === 'AbortError') return; }
  }
  state.exporting = true;
  state.abort = new AbortController();
  setBusy(true);
  $('expResult').hidden = true;
  try {
    const res = await exportAudioOnly({
      probe: refProbe(segs), segments: segs, total, plan, format: fmt, target, fileHandle: handle, signal: state.abort.signal,
      onProgress: (d, t) => {
        $('progBar').style.width = (100 * d / Math.max(0.1, t)).toFixed(1) + '%';
        $('progText').textContent = `${(100 * d / Math.max(0.1, t)).toFixed(0)}% · ${fmtTime(d, false)} of ${fmtTime(t, false)}`;
      },
    });
    if (target === 'memory') download(res.blob, fileBase(state.file.name) + '_audio.' + res.kind);
    showResult('ok', `Saved the sound (${res.kind.toUpperCase()}) in ${dur2(res.seconds)}. ` + (target === 'file' ? 'Saved where you chose.' : 'Your browser downloaded the file.') + note + (res.note ? ' ' + res.note : ''));
  } catch (err) {
    if (err && err.name === 'AbortError') showResult('err', 'Cancelled.');
    else showResult('err', 'Could not save the sound: ' + (err && err.message ? err.message : err));
    console.error(err);
  } finally {
    state.exporting = false;
    state.abort = null;
    setBusy(false);
  }
}

const BASE_TITLE = 'Lecture Video Editor';
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.exporting && document.title !== BASE_TITLE) document.title = BASE_TITLE; });
async function runExport(bench) {
  let res_ok = false, res_fail = false;
  if (state.exporting) return;
  const prob = exportProblem();
  if (prob) { showResult('err', prob); return; }
  if (state.sync.on) stopSync();
  player.pause();
  for (const o of P().overlays) if (o.type === 'image') await ensureImage(o.imgId);
  for (const c of P().clips) if (isCard(c) && c.card.bg.kind === 'image') await ensureImage(c.card.bg.imgId);

  const segs = bench ? limitSegments(state.segs, 20) : state.segs;
  const { w: W, h: H } = currentOutSize();
  const bitrate = currentBitrate(W, H);
  const total = segLen(segs);
  const name = fileBase(state.file.name) + '_edited.mp4';

  let handle = null, target = 'memory';
  if (!bench && P().export.disk && window.showSaveFilePicker) {
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
      target = 'file';
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      target = 'memory';
    }
  }
  if (!bench && target === 'memory') {
    const estMB = (bitrate + 128000) * total / 8 / 1048576;
    if (estMB > 700 && !confirm(`This export will be about ${(estMB / 1024).toFixed(1)} GB and will be built in memory. Tick “Save straight to disk” for long videos. Continue anyway?`)) return;
  }

  let audioPlan;
  try { audioPlan = await buildAudioPlan(segs); } catch (e) { showResult('err', 'Could not prepare the sound: ' + (e && e.message ? e.message : e)); return; }

  state.exporting = true;
  state.abort = new AbortController();
  setBusy(true);
  $('expResult').hidden = true;
  const beforeUnload = ev => { ev.preventDefault(); ev.returnValue = ''; };
  window.addEventListener('beforeunload', beforeUnload);
  // keep the screen from sleeping during a long export (the computer going to sleep would stop it)
  let wake = null;
  try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) { wake = null; }
  const hiddenNote = () => { if (document.hidden && state.exporting) setChip('Export running in the background; it is faster when this tab is visible.', 'warn'); };
  document.addEventListener('visibilitychange', hiddenNote);

  try {
    const res = await exportVideo({
      probe: refProbe(segs), cardImages: images, pipProbes: new Map(P().overlays.filter(o => o.type === 'pip').map(o => [o.src, srcProbe(o.src)])), segments: segs, W, H, project: P(), resources,
      bitrate, maxFps: Number(P().export.maxFps) || 0, keepAudio: P().export.audio,
      target, fileHandle: handle, signal: state.abort.signal, audioPlan,
      onStage: msg => { $('progText').textContent = msg; $('progBar').style.width = '0%'; },
      onProgress: ({ done, total: tt, elapsed, stage }) => {
        const frac = tt ? done / tt : 0;
        if (stage === 'sound') { $('progBar').style.width = (frac * 100).toFixed(1) + '%'; $('progText').textContent = `Processing the sound… ${(frac * 100).toFixed(0)}%`; document.title = `⏳ Sound ${(frac * 100).toFixed(0)}% · ${BASE_TITLE}`; return; }
        $('progBar').style.width = (frac * 100).toFixed(1) + '%';
        const speed = done / Math.max(0.5, elapsed);
        const eta = speed > 0 ? (tt - done) / speed : 0;
        document.title = `⏳ ${(frac * 100).toFixed(0)}% · ${dur2(eta)} left · ${BASE_TITLE}`;
        $('progText').textContent = `${(frac * 100).toFixed(0)}% · ${fmtTime(done, false)} of ${fmtTime(tt, false)} · ${speed.toFixed(1)}× real-time · about ${dur2(eta)} left`;
      },
    });
    res_ok = !bench;
    const speed = res.speed.toFixed(1);
    const hw = res.hardware === 'prefer-hardware' ? 'graphics chip' : 'software';
    if (bench) {
      const full = segLen(state.segs) / Math.max(0.01, res.speed);
      showResult('ok', `Speed test: ${fmtTime(total, false)} of video took ${res.seconds.toFixed(1)} s (${speed}× real-time, ${hw} encoder). Your whole edited video (${fmtTime(segLen(state.segs), false)}) should export in about ${dur2(full)}.`);
    } else {
      if (target === 'memory') download(res.blob, name);
      showResult('ok', `Done in ${dur2(res.seconds)} (${speed}× real-time, ${hw} encoder). ` +
        (target === 'file' ? 'Saved where you chose.' : 'Your browser downloaded the file: ' + name) +
        (res.audioKept
          ? (res.audioCodec === 'opus' ? ' (The sound was saved as Opus because this browser cannot make AAC here. Some older players may not play it.)' : '')
          : (audioPlan.note ? ' (No sound: ' + audioPlan.note + ')' : ' (No sound in this export.)')));
    }
  } catch (err) {
    res_fail = !(err && err.name === 'AbortError');
    if (err && err.name === 'AbortError') showResult('err', 'Export cancelled.');
    else showResult('err', 'Export failed: ' + (err && err.message ? err.message : err));
    console.error(err);
  } finally {
    window.removeEventListener('beforeunload', beforeUnload);
    document.removeEventListener('visibilitychange', hiddenNote);
    document.title = res_ok ? `✅ Export done · ${BASE_TITLE}` : (res_fail ? `⚠ Export stopped · ${BASE_TITLE}` : BASE_TITLE);
    try { if (wake) wake.release(); } catch (e) { /* ignore */ }
    state.exporting = false;
    state.abort = null;
    setBusy(false);
  }
}
function setBusy(b) {
  $('progWrap').hidden = !b;
  $('btnCancel').hidden = !b;
  $('btnExport').disabled = b;
  $('btnBench').disabled = b;
  if (b) { $('progBar').style.width = '0%'; $('progText').textContent = 'Starting…'; }
}

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ------------------------------------------------------------------ backup / restore

// ------------------------------------------------------------------ wiring

function applyProjectToUI() {
  updateFormatUI();
  refreshWmSelect();
  updateCaptionUI();
  audioUI.refresh();
  $('expQuality').value = P().export.quality;
  $('expFps').value = String(P().export.maxFps);
  $('expAudio').checked = P().export.audio;
  $('expDisk').checked = P().export.disk;
  $('expDisk').disabled = !window.showSaveFilePicker;
}

function isTyping(el) { return el && (el.tagName === 'INPUT' && el.type !== 'range' && el.type !== 'checkbox' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'); }

function init() {
  initFormat(); initWatermarkUI();
  bindFormat(); bindWatermark(); bindCaptions(); bindExport(); bindTimeline(); bindCards(); bindOverlays(); bindMarks(); bindTransitions(); bindGroups();
  bindPanelToggle();
  bindGuide({ openTab: t => { const b = document.querySelector(`.tabs button[data-tab=${t}]`); if (b) b.click(); } }); renderOverlays(); updateUndoButtons();
  applyProjectToUI();
  recalc();
  layoutCanvas();

  // tabs
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach(t => t.hidden = t.id !== 'tab-' + b.dataset.tab);
  });

  // open / drop
  $('btnNewShow').onclick = e => { e.stopPropagation(); startSlideshow(); };
  renderRecent();
  $('btnOpen').onclick = () => $('fileInput').click();
  $('dropzone').onclick = () => $('fileInput').click();
  $('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; openFile(f); };
  ['dragover', 'dragenter'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.remove('drag'); }));
  document.addEventListener('drop', e => {
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (!f) return;
    if (!state.file) openFile(f);
    else if (confirm('Add this video to the timeline at the playhead?\n\n(Use the “Open video” button to start a different project instead.)')) addVideoFile(f);
  });
  $('btnBackup').onclick = () => pack.saveBackup();
  $('btnRestore').onclick = () => $('restoreInput').click();
  $('restoreInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) pack.restoreAny(f); };
  $('pkgSave').onclick = () => pack.savePackage(true);
  $('pkgSaveLight').onclick = () => pack.savePackage(false);
  $('pkgPick').onclick = () => $('pkgVideos').click();
  $('pkgVideos').onchange = e => { const fs = [...e.target.files]; e.target.value = ''; if (fs.length) pack.finishWithVideos(fs); };
  $('pkgCancel').onclick = () => pack.cancelPackage();
  $('pkgOpen').onclick = () => $('pkgInput').click();
  $('pkgInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) pack.importPackage(f); };

  // transport
  $('btnPlay').onclick = togglePlay;
  $('btnBack').onclick = () => seekTo(player.currentTime - 5);
  $('btnFwd').onclick = () => seekTo(player.currentTime + 5);
  $('btnIn').onclick = setIn;
  $('btnOut').onclick = setOut;
  $('btnCutStart').onclick = cutStart;
  $('btnCutEnd').onclick = cutEnd;
  $('seek').addEventListener('pointerdown', () => { state.dragging = true; });
  window.addEventListener('pointerup', () => { state.dragging = false; });
  $('seek').oninput = e => seekTo(Number(e.target.value));
  player.addEventListener('play', () => { $('btnPlay').textContent = '⏸'; });
  player.addEventListener('pause', () => { $('btnPlay').textContent = '▶'; state.dirty = true; });
  player.addEventListener('seeked', () => { state.dirty = true; });

  document.addEventListener('keydown', e => {
    if (state.sync.on && e.key === 'Enter') { e.preventDefault(); syncTap(); return; }
    if (state.sync.on && e.key === 'Escape') { stopSync(); return; }
    if (state.sync.on && e.key === 'Backspace' && !isTyping(e.target)) { e.preventDefault(); syncUndo(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !isTyping(e.target)) {
      const z = e.key.toLowerCase();
      if (z === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if (z === 'y' || (z === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
      return;
    }
    if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (k === 's') doSplit();
    else if (e.key === 'Delete') doDelete();
    else if (k === 'i') setIn();
    else if (k === 'o') setOut();
    else if (k === 'x') cutStart();
    else if (k === 'c') cutEnd();
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(player.currentTime - (e.shiftKey ? 5 : 1 / 30)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(player.currentTime + (e.shiftKey ? 5 : 1 / 30)); }
  });

  // installable app + offline
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline mode unavailable */ });
  }
  updateExportInfo();
  requestAnimationFrame(loop);
}

init();
