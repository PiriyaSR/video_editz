import { PRESETS, FONTS, outputSize, renderFrame } from './render.js';
import { keepSegments, keptDuration, nextKeepStart } from './timeline.js';
import { cuesFromText, fmtTime, parseTime, toSRT, parseSRT } from './captions.js';
import { probeMP4, exportVideo } from './export.js';
import { createAudioUI, wetFor } from './audioui.js';
import { prepareOverlays, audioChannels, exportAudioOnly, pickAudioCodec, SR } from './audio.js';

const $ = id => document.getElementById(id);
const vid = $('vid'), canvas = $('preview'), ctx = canvas.getContext('2d');
const LIB_KEY = 've.watermarks';
const PROJ_PREFIX = 've.project.';
const PREVIEW_MAX = 1100;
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
    v: 1,
    trim: { in: 0, out: duration || 0 },
    cuts: [],
    format: { preset: '16:9-1080', fit: 'fit', bg: 'blur', color: '#000000', cropX: 0.5, guides: false },
    wm: { enabled: false, id: null },
    captions: {
      enabled: true, script: '', cues: [],
      style: { size: 5.2, pos: 'bottom', margin: 6, color: '#ffffff', bgOpacity: 0.55, font: 'Nirmala UI', bold: true, outline: false },
    },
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
  file: null, probe: null, url: null, duration: 0,
  project: defaultProject(0), segs: [], library: loadLibrary(),
  wmImage: null, wmImageKey: '', cutStart: null,
  sync: { on: false, i: 0 }, dirty: true, exporting: false, abort: null, dragging: false, lastCue: -2,
};
window.__ve = state; // handy for debugging
const P = () => state.project;
const resources = { wm: null, wmImage: null };
const audioUI = createAudioUI({ $, P, vid, state, changed });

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

function recalc() {
  const p = P();
  state.segs = keepSegments(p.trim.in, p.trim.out, p.cuts);
  renderMarks();
  renderCuts();
  $('trimInfo').textContent = state.file
    ? `Keeping ${fmtTime(p.trim.in, false)} → ${fmtTime(p.trim.out, false)}` : '';
  $('editedLabel').textContent = state.file ? `Edited length ${fmtTime(keptDuration(state.segs), false)}` : '';
  updateExportInfo();
  state.dirty = true;
}

function dims() {
  const vw = vid.videoWidth || 1920, vh = vid.videoHeight || 1080;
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

async function openFile(file) {
  if (!file) return;
  if (state.url) URL.revokeObjectURL(state.url);
  state.file = file;
  state.probe = null;
  state.url = URL.createObjectURL(file);
  setChip('Reading video…', '');
  vid.src = state.url;
  try {
    await new Promise((res, rej) => {
      vid.onloadedmetadata = res;
      vid.onerror = () => rej(new Error('This browser cannot play this video file.'));
    });
  } catch (e) {
    setChip(e.message, 'warn');
    state.file = null;
    return;
  }
  vid.onerror = null;
  state.duration = vid.duration;
  const saved = (() => { try { return JSON.parse(localStorage.getItem(projKey()) || 'null'); } catch (e) { return null; } })();
  state.project = mergeDefaults(defaultProject(state.duration), saved);
  if (!saved || !(P().trim.out > 0) || P().trim.out > state.duration + 0.5) state.project.trim = { in: 0, out: state.duration };
  $('dropzone').hidden = true;
  $('seek').max = state.duration;
  applyProjectToUI();
  layoutCanvas();
  recalc();
  vid.currentTime = P().trim.in;
  state.dirty = true;

  probeMP4(file).then(pr => {
    state.probe = pr;
    if (!pr.ok) {
      setChip('Preview works, but export needs an MP4/MOV file. ' + pr.reason, 'warn');
    } else {
      const v = pr.video;
      const bits = [`${v.dispW}×${v.dispH}`, `${pr.fps.toFixed(0)} fps`, v.codec.split('.')[0].toUpperCase(),
        pr.audio ? (pr.audio.isAAC ? 'AAC audio' : pr.audio.codec + ' audio') : 'no audio', fmtTime(state.duration, false)];
      setChip('✓ ' + bits.join(' · '), pr.notes.length ? 'warn' : 'ok');
      if (pr.notes.length) $('expInfo').textContent = pr.notes.join(' ');
    }
    updateExportInfo();
  });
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

function draw() {
  const W = canvas.width, H = canvas.height;
  const t = state.file ? vid.currentTime : 0;
  const hasFrame = state.file && vid.readyState >= 2;
  renderFrame(ctx, W, H, hasFrame ? vid : null, vid.videoWidth || 16, vid.videoHeight || 9, 0, P(), resources, t);
  if (P().format.guides) drawGuides(W, H);
  updateTransport(t);
}

function updateTransport(t) {
  $('timeLabel').textContent = `${fmtTime(t)} / ${fmtTime(state.duration || 0)}`;
  if (!state.dragging) $('seek').value = t;
  const idx = P().captions.cues.findIndex(c => t >= c.start && t < c.end);
  if (idx !== state.lastCue) {
    state.lastCue = idx;
    document.querySelectorAll('#cueList .cue').forEach((el, i) => el.classList.toggle('active', i === idx));
  }
}

function enforcePlayback() {
  const t = vid.currentTime;
  const p = P();
  if (t >= p.trim.out - 0.03) { vid.pause(); vid.currentTime = p.trim.out; return; }
  const n = nextKeepStart(state.segs, t);
  if (n === null) { vid.pause(); return; }
  if (n > t + 0.001) vid.currentTime = n;
}

function loop() {
  if (state.file && !vid.paused) { enforcePlayback(); state.dirty = true; }
  audioUI.tick();
  if (state.dirty) { state.dirty = false; draw(); }
  requestAnimationFrame(loop);
}

function togglePlay() {
  if (!state.file) return;
  if (vid.paused) {
    const n = nextKeepStart(state.segs, vid.currentTime);
    if (n === null || vid.currentTime >= P().trim.out - 0.05) vid.currentTime = state.segs.length ? state.segs[0].s : 0;
    else if (n > vid.currentTime) vid.currentTime = n;
    vid.play();
  } else vid.pause();
}
function seekTo(t) {
  if (!state.file) return;
  vid.currentTime = clamp(t, 0, state.duration);
  state.dirty = true;
}

// ------------------------------------------------------------------ trim & cuts

function renderMarks() {
  const m = $('marks');
  m.textContent = '';
  const d = state.duration;
  if (!d || !state.file) return;
  const add = (cls, s, e) => {
    const el = document.createElement('div');
    el.className = cls;
    el.style.left = (s / d * 100) + '%';
    el.style.width = Math.max(0.3, (e - s) / d * 100) + '%';
    m.appendChild(el);
  };
  add('keep', P().trim.in, P().trim.out);
  P().cuts.forEach(c => add('cut', c.s, c.e));
  if (state.cutStart !== null) add('pending', state.cutStart, state.cutStart);
}
function renderCuts() {
  const l = $('cutList');
  l.textContent = '';
  P().cuts.forEach((c, i) => {
    const el = document.createElement('div');
    el.className = 'cutitem';
    const lbl = document.createElement('span');
    lbl.textContent = `Removed ${fmtTime(c.s, false)} → ${fmtTime(c.e, false)}`;
    lbl.style.cursor = 'pointer';
    lbl.onclick = () => seekTo(c.s - 1);
    const x = document.createElement('button');
    x.textContent = '✕';
    x.title = 'Put this section back';
    x.onclick = () => { P().cuts.splice(i, 1); recalc(); changed(); };
    el.append(lbl, x);
    l.appendChild(el);
  });
}
function setIn() {
  if (!state.file) return;
  P().trim.in = clamp(vid.currentTime, 0, P().trim.out - 0.2);
  recalc(); changed();
}
function setOut() {
  if (!state.file) return;
  P().trim.out = clamp(vid.currentTime, P().trim.in + 0.2, state.duration);
  recalc(); changed();
}
function cutStart() {
  if (!state.file) return;
  state.cutStart = vid.currentTime;
  renderMarks();
  $('trimInfo').textContent = `Cut starts at ${fmtTime(state.cutStart, false)} — move to where it ends and press C`;
}
function cutEnd() {
  if (!state.file || state.cutStart === null) return;
  const s = Math.min(state.cutStart, vid.currentTime), e = Math.max(state.cutStart, vid.currentTime);
  state.cutStart = null;
  if (e - s > 0.05) P().cuts.push({ s, e });
  recalc(); changed();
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
    const { cues, mode } = cuesFromText(text, state.segs, { maxChars: Number($('capMax').value) || 42 });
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
    const t = vid.currentTime;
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
    if (a === 'ns') { cue.start = vid.currentTime; row.querySelector('.s').value = fmtTime(cue.start); changed(); }
    if (a === 'ne') { cue.end = vid.currentTime; row.querySelector('.e').value = fmtTime(cue.end); changed(); }
    if (a === 'del') { c().cues.splice(i, 1); renderCues(); changed(); }
  });

  $('capSync').onclick = () => (state.sync.on ? stopSync() : startSync());
}

// Tap-to-sync: play the video and press Enter when each line starts.
function startSync() {
  if (!state.file) { alert('Open a video first.'); return; }
  if (!P().captions.cues.length) { alert('First paste your text and press “Make captions from this text”.'); return; }
  state.sync = { on: true, i: 0 };
  seekTo(P().trim.in);
  $('capSync').textContent = 'Stop tap-sync';
  updateSyncBanner();
  vid.play();
}
function stopSync() {
  state.sync.on = false;
  $('capSync').textContent = 'Tap-to-sync';
  $('syncBanner').hidden = true;
  vid.pause();
  renderCues(); changed();
}
function updateSyncBanner() {
  const b = $('syncBanner'), cues = P().captions.cues, i = state.sync.i;
  b.hidden = false;
  if (i < cues.length) b.textContent = `Press ENTER when this line starts (${i + 1}/${cues.length}):  “${cues[i].text}”   ·  Backspace = undo · Esc = stop`;
  else b.textContent = 'Press ENTER once more where the last caption ends (or Esc to finish).';
}
function syncTap() {
  const cues = P().captions.cues, i = state.sync.i, t = Math.max(0, vid.currentTime - SYNC_LEAD);
  if (i < cues.length) {
    cues[i].start = t;
    if (i > 0) cues[i - 1].end = t;
    state.sync.i++;
    updateSyncBanner();
    state.dirty = true;
  } else {
    cues[cues.length - 1].end = vid.currentTime;
    stopSync();
  }
}
function syncUndo() {
  if (state.sync.i > 0) { state.sync.i--; updateSyncBanner(); }
}

// ------------------------------------------------------------------ export tab

const BPP = { small: 1.0, standard: 1.9, high: 3.6 }; // bits per pixel per second

function currentOutSize() {
  const pr = state.probe && state.probe.ok ? state.probe.video : null;
  return outputSize(P().format.preset, pr ? pr.dispW : (vid.videoWidth || 1920), pr ? pr.dispH : (vid.videoHeight || 1080));
}
function currentBitrate(w, h) {
  return Math.max(800000, w * h * (BPP[P().export.quality] || BPP.standard));
}
function updateExportInfo() {
  if (!state.file) { $('expInfo').textContent = 'Open a video to see the export details.'; return; }
  const { w, h } = currentOutSize();
  const dur = keptDuration(state.segs);
  const mb = (currentBitrate(w, h) + 128000) * dur / 8 / 1048576;
  const base = `Output ${w}×${h} · length ${fmtTime(dur, false)} · about ${mb < 1000 ? mb.toFixed(0) + ' MB' : (mb / 1024).toFixed(1) + ' GB'}`;
  const notes = state.probe && state.probe.ok && state.probe.notes.length ? ' · ' + state.probe.notes.join(' ') : '';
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
    const d = Math.min(s.e - s.s, left);
    out.push({ s: s.s, e: s.s + d });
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

// Decide how the sound is handled: copied untouched (fast), or processed (noise removal, mixing…).
async function buildAudioPlan(segs, force = false) {
  const probe = state.probe, au = P().audio;
  if (!force && !P().export.audio) return { mode: 'none' };
  const inputs = audioUI.getOverlayInputs(segs);
  const wet = wetFor(au);
  const a = probe.audio;
  const untouched = !au.clean && !au.level && !au.mute && au.origVol >= 0.999 && inputs.length === 0;
  const nch = audioChannels(probe, inputs.some(i => i.buffer.numberOfChannels > 1));
  const base = { nch, settings: { clean: au.clean, wet, level: au.level, origGain: au.mute ? 0 : au.origVol }, overlays: [] };
  if (untouched) {
    if (!a) return { mode: 'none' };
    if (a.isAAC) return { mode: 'copy', ...base };
  }
  if (a) {
    const ok = window.AudioDecoder
      ? await AudioDecoder.isConfigSupported({ codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.asc || undefined }).then(r => r.supported).catch(() => false)
      : false;
    if (!ok) return { mode: 'none', note: 'The sound of this video uses a format this browser cannot read.' };
  }
  base.overlays = await prepareOverlays(inputs, nch, wet, Math.round(keptDuration(segs) * SR));
  return { mode: 'process', ...base };
}

async function runAudioOnly() {
  if (state.exporting) return;
  if (!state.file) { showResult('err', 'Open a video first.'); return; }
  if (!state.probe || !state.probe.ok) { showResult('err', 'Saving the sound needs an MP4 or MOV file. ' + (state.probe ? state.probe.reason : 'Still reading the file…')); return; }
  const segs = state.segs;
  if (!segs.length) { showResult('err', 'Nothing to save: the kept part of the video is empty.'); return; }
  if (state.sync.on) stopSync();
  vid.pause();
  let plan;
  try { plan = await buildAudioPlan(segs, true); } catch (e) { showResult('err', 'Could not prepare the sound: ' + (e && e.message ? e.message : e)); return; }
  if (plan.mode === 'none') { showResult('err', 'There is no sound to save. ' + (plan.note || 'This video has no sound track and no voices were added.')); return; }
  let fmt = $('expAudioFmt').value, note = '';
  if (fmt === 'm4a' && plan.mode !== 'copy' && !(await pickAudioCodec(plan.nch, false))) {
    fmt = 'wav';
    note = ' This browser cannot make AAC sound here, so a WAV file was saved instead.';
  }
  const total = keptDuration(segs);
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
      probe: state.probe, segments: segs, total, plan, format: fmt, target, fileHandle: handle, signal: state.abort.signal,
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

async function runExport(bench) {
  if (state.exporting) return;
  if (!state.file) { showResult('err', 'Open a video first.'); return; }
  if (!state.probe || !state.probe.ok) {
    showResult('err', 'Export needs an MP4 or MOV file (H.264 video). ' + (state.probe ? state.probe.reason : 'Still reading the file…'));
    return;
  }
  if (!state.segs.length) { showResult('err', 'Nothing to export: the kept part of the video is empty.'); return; }
  if (state.sync.on) stopSync();
  vid.pause();

  const segs = bench ? limitSegments(state.segs, 20) : state.segs;
  const { w: W, h: H } = currentOutSize();
  const bitrate = currentBitrate(W, H);
  const total = keptDuration(segs);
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
    if (estMB > 1500 && !confirm(`This export will be about ${(estMB / 1024).toFixed(1)} GB and will be built in memory. Tick “Save straight to disk” for long videos. Continue anyway?`)) return;
  }

  let audioPlan;
  try { audioPlan = await buildAudioPlan(segs); } catch (e) { showResult('err', 'Could not prepare the sound: ' + (e && e.message ? e.message : e)); return; }

  state.exporting = true;
  state.abort = new AbortController();
  setBusy(true);
  $('expResult').hidden = true;
  const beforeUnload = ev => { ev.preventDefault(); ev.returnValue = ''; };
  window.addEventListener('beforeunload', beforeUnload);

  try {
    const res = await exportVideo({
      probe: state.probe, segments: segs, W, H, project: P(), resources,
      bitrate, maxFps: Number(P().export.maxFps) || 0, keepAudio: P().export.audio,
      target, fileHandle: handle, signal: state.abort.signal, audioPlan,
      onStage: msg => { $('progText').textContent = msg; $('progBar').style.width = '0%'; },
      onProgress: ({ done, total: tt, elapsed, stage }) => {
        const frac = tt ? done / tt : 0;
        if (stage === 'sound') { $('progBar').style.width = (frac * 100).toFixed(1) + '%'; $('progText').textContent = `Processing the sound… ${(frac * 100).toFixed(0)}%`; return; }
        $('progBar').style.width = (frac * 100).toFixed(1) + '%';
        const speed = done / Math.max(0.5, elapsed);
        const eta = speed > 0 ? (tt - done) / speed : 0;
        $('progText').textContent = `${(frac * 100).toFixed(0)}% · ${fmtTime(done, false)} of ${fmtTime(tt, false)} · ${speed.toFixed(1)}× real-time · about ${dur2(eta)} left`;
      },
    });
    const speed = res.speed.toFixed(1);
    const hw = res.hardware === 'prefer-hardware' ? 'graphics chip' : 'software';
    if (bench) {
      const full = keptDuration(state.segs) / Math.max(0.01, res.speed);
      showResult('ok', `Speed test: ${fmtTime(total, false)} of video took ${res.seconds.toFixed(1)} s (${speed}× real-time, ${hw} encoder). Your whole edited video (${fmtTime(keptDuration(state.segs), false)}) should export in about ${dur2(full)}.`);
    } else {
      if (target === 'memory') download(res.blob, name);
      showResult('ok', `Done in ${dur2(res.seconds)} (${speed}× real-time, ${hw} encoder). ` +
        (target === 'file' ? 'Saved where you chose.' : 'Your browser downloaded the file: ' + name) +
        (res.audioKept
          ? (res.audioCodec === 'opus' ? ' (The sound was saved as Opus because this browser cannot make AAC here. Some older players may not play it.)' : '')
          : (audioPlan.note ? ' (No sound: ' + audioPlan.note + ')' : ' (No sound in this export.)')));
    }
  } catch (err) {
    if (err && err.name === 'AbortError') showResult('err', 'Export cancelled.');
    else showResult('err', 'Export failed: ' + (err && err.message ? err.message : err));
    console.error(err);
  } finally {
    window.removeEventListener('beforeunload', beforeUnload);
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

function backup() {
  const projects = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k.startsWith(PROJ_PREFIX)) projects[k] = JSON.parse(localStorage.getItem(k));
  }
  const data = { app: 'lecture-video-editor', version: 1, saved: new Date().toISOString(), watermarks: state.library, projects };
  download(new Blob([JSON.stringify(data)], { type: 'application/json' }), 'video-editor-backup.json');
}
async function restore(file) {
  try {
    const d = JSON.parse(await file.text());
    if (d.app !== 'lecture-video-editor') throw new Error('not a backup file');
    const ids = new Set(state.library.map(w => w.id));
    (d.watermarks || []).forEach(w => { if (!ids.has(w.id)) state.library.push(w); });
    saveLibrary();
    Object.entries(d.projects || {}).forEach(([k, v]) => { if (k.startsWith(PROJ_PREFIX) && !localStorage.getItem(k)) localStorage.setItem(k, JSON.stringify(v)); });
    refreshWmSelect();
    alert('Backup loaded. Watermarks were added; project settings come back when you open the same video file again.');
  } catch (e) { alert('That does not look like a backup file from this editor.'); }
}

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
  bindFormat(); bindWatermark(); bindCaptions(); bindExport();
  applyProjectToUI();
  recalc();
  layoutCanvas();

  // tabs
  document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach(t => t.hidden = t.id !== 'tab-' + b.dataset.tab);
  });

  // open / drop
  $('btnOpen').onclick = () => $('fileInput').click();
  $('dropzone').onclick = () => $('fileInput').click();
  $('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; openFile(f); };
  ['dragover', 'dragenter'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.add('drag'); }));
  ['dragleave', 'drop'].forEach(ev => document.addEventListener(ev, e => { e.preventDefault(); $('dropzone').classList.remove('drag'); }));
  document.addEventListener('drop', e => { const f = e.dataTransfer && e.dataTransfer.files[0]; if (f) openFile(f); });
  $('btnBackup').onclick = backup;
  $('btnRestore').onclick = () => $('restoreInput').click();
  $('restoreInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) restore(f); };

  // transport
  $('btnPlay').onclick = togglePlay;
  $('btnBack').onclick = () => seekTo(vid.currentTime - 5);
  $('btnFwd').onclick = () => seekTo(vid.currentTime + 5);
  $('btnIn').onclick = setIn;
  $('btnOut').onclick = setOut;
  $('btnCutStart').onclick = cutStart;
  $('btnCutEnd').onclick = cutEnd;
  $('seek').addEventListener('pointerdown', () => { state.dragging = true; });
  window.addEventListener('pointerup', () => { state.dragging = false; });
  $('seek').oninput = e => seekTo(Number(e.target.value));
  vid.addEventListener('play', () => { $('btnPlay').textContent = '⏸'; });
  vid.addEventListener('pause', () => { $('btnPlay').textContent = '▶'; state.dirty = true; });
  vid.addEventListener('seeked', () => { state.dirty = true; });
  vid.addEventListener('loadeddata', () => { layoutCanvas(); state.dirty = true; });

  document.addEventListener('keydown', e => {
    if (state.sync.on && e.key === 'Enter') { e.preventDefault(); syncTap(); return; }
    if (state.sync.on && e.key === 'Escape') { stopSync(); return; }
    if (state.sync.on && e.key === 'Backspace' && !isTyping(e.target)) { e.preventDefault(); syncUndo(); return; }
    if (isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (k === 'i') setIn();
    else if (k === 'o') setOut();
    else if (k === 'x') cutStart();
    else if (k === 'c') cutEnd();
    else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(vid.currentTime - (e.shiftKey ? 5 : 1 / 30)); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(vid.currentTime + (e.shiftKey ? 5 : 1 / 30)); }
  });

  // installable app + offline
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline mode unavailable */ });
  }
  updateExportInfo();
  requestAnimationFrame(loop);
}

init();
