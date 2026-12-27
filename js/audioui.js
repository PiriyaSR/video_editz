// The "Audio" tab: sound settings, inserted voices/music, voice-over recording, live preview.
import { fmtTime, parseTime } from './captions.js';
import { SR, renderToBuffer, audioChannels } from './audio.js';

const FADES = [0, 1, 2, 3, 5].map(v => `<option value="${v}">${v ? v + ' s' : 'none'}</option>`).join('');
const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---- small IndexedDB store for the audio files (kept in this browser, next to your projects) ----
const DB_NAME = 've-audio', STORE = 'clips';
function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idb(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const tx = d.transaction(STORE, mode);
    const out = fn(tx.objectStore(STORE));
    tx.oncomplete = () => res(out && out.result);
    tx.onerror = () => rej(tx.error);
  });
}
export const putBlob = (id, blob) => idb('readwrite', s => s.put(blob, id));
export const getBlob = id => idb('readonly', s => s.get(id));
const delBlob = id => idb('readwrite', s => s.delete(id));

export const wetFor = au => (au.strength === 'gentle' ? 0.6 : 1);

export function createAudioUI(api) {
  const { $, P, vid, state, changed, getSegments } = api;
  const bufs = new Map();     // clip id -> decoded AudioBuffer (48 kHz)
  const missing = new Set();  // clip ids whose audio data could not be found
  let ac = null, playing = [], rec = null, lastVol = -1;

  function getAC() {
    if (!ac) ac = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SR });
    return ac;
  }
  async function decode(blob) {
    return getAC().decodeAudioData(await blob.arrayBuffer());
  }

  // ----- timeline helpers -----
  // everything is in timeline seconds now: a voice starts where its start time says
  const outStartOf = c => (c.start < state.duration ? c.start : null);
  const outPos = t => t;

  // ----- live preview of inserted voices while the video plays -----
  function stopPreview() {
    for (const n of playing) { try { n.src.stop(); } catch (e) { /* already stopped */ } try { n.g.disconnect(); } catch (e) { /* ignore */ } }
    playing = [];
  }
  function resync() {
    stopPreview();
    if (!state.file || vid.paused || !P().audio.clips.length) return;
    const ctx = getAC();
    if (ctx.state === 'suspended') ctx.resume();
    const o = outPos(vid.currentTime);
    if (o === null) return;
    const now = ctx.currentTime;
    for (const c of P().audio.clips) {
      const b = bufs.get(c.id), s = outStartOf(c);
      if (!b || s === null) continue;
      const endT = c.loop ? Math.max(s + b.duration, state.duration) : s + b.duration;
      if (endT <= o) continue;
      const src = ctx.createBufferSource();
      src.buffer = b;
      const g = ctx.createGain();
      const G = c.gain, t0 = now + (s - o), t1 = now + (endT - o);
      const gAt = t => G * Math.min(1, c.fin ? Math.max(0, (t - t0) / c.fin) : 1, c.fout ? Math.max(0, (t1 - t) / c.fout) : 1);
      g.gain.setValueAtTime(gAt(Math.max(now, t0)), now);
      if (c.fin && t0 + c.fin > now) g.gain.linearRampToValueAtTime(gAt(t0 + c.fin), t0 + c.fin);
      if (c.fout && t1 - c.fout > now) { g.gain.setValueAtTime(gAt(t1 - c.fout), t1 - c.fout); }
      if (c.fout) g.gain.linearRampToValueAtTime(0, t1);
      src.connect(g).connect(ctx.destination);
      if (c.loop) { src.loop = true; }
      if (s >= o) src.start(now + (s - o)); else src.start(now, c.loop ? (o - s) % b.duration : o - s);
      if (c.loop) src.stop(t1);
      playing.push({ src, g });
    }
  }

  // Called every animation frame: lowers/silences the video's own sound while an inserted voice plays.
  function tick() {
    if (!state.file) return;
    const au = P().audio;
    let f = 1;
    if (au.clips.length) {
      const o = outPos(vid.currentTime);
      if (o !== null) {
        for (const c of au.clips) {
          const b = bufs.get(c.id), s = outStartOf(c);
          const endT = b ? (c.loop ? Math.max(s + b.duration, state.duration) : s + b.duration) : 0;
          if (b && s !== null && o >= s - 0.03 && o < endT + 0.03) f = Math.min(f, c.orig);
        }
      }
    }
    const v = au.mute ? 0 : clamp(au.origVol * f, 0, 1);
    if (Math.abs(v - lastVol) > 0.002) { vid.volume = v; lastVol = v; }
  }

  // ----- clips -----
  async function addClip(blob, name, start, isRec) {
    const id = uid();
    let buf;
    try { buf = await decode(blob); } catch (e) { alert('This browser could not read that audio file. Try an MP3, M4A or WAV file.'); return; }
    try { await putBlob(id, blob); } catch (e) { alert('The audio could not be saved in the browser storage, so it will be lost when you close the page.'); }
    bufs.set(id, buf);
    P().audio.clips.push({ id, name, start, gain: 1, orig: isRec ? 0 : 1, clean: !!isRec, dur: buf.duration, rec: !!isRec, ext: blob.type.includes('wav') ? 'wav' : blob.type.includes('mp4') ? 'm4a' : blob.type.includes('mpeg') ? 'mp3' : 'webm' });
    P().audio.clips.sort((a, b) => a.start - b.start);
    changed(false);
    renderList();
    resync();
    state.dirty = true;
  }

  function renderList() {
    const list = $('audList');
    list.textContent = '';
    const clips = P().audio.clips;
    $('audEmpty').hidden = clips.length > 0;
    clips.forEach((c, i) => {
      const d = document.createElement('div');
      d.className = 'clip';
      d.dataset.i = i;
      const miss = missing.has(c.id);
      d.innerHTML =
        '<div class="head"><input class="nm" type="text" title="Name"><button data-a="del" class="danger" title="Remove">✕</button></div>' +
        (miss ? '<div class="small warnline">The audio data for this clip is not in this browser any more. Remove it and add the file again.</div>' : '') +
        '<div class="row wrap"><label>Starts at <input class="st" type="text" style="width:84px"></label>' +
        '<button data-a="now" title="Use the current video time">⏱ now</button>' +
        '<span class="muted small">lasts ' + fmtTime(c.dur, false) + '</span></div>' +
        '<label>Volume (middle = as recorded) <input class="vol" type="range" min="0" max="2" step="0.05"></label>' +
        '<label>The video’s own sound while this plays ' +
        '<select class="orig"><option value="1">Keep it</option><option value="0.2">Lower it</option><option value="0">Silence it</option></select></label>' +
        '<div class="row wrap"><label class="check"><input class="lp" type="checkbox"> Repeat until the video ends (for music)</label>' +
        '<label>Fade in <select class="fi">' + FADES + '</select></label><label>Fade out <select class="fo">' + FADES + '</select></label></div>' +
        '<div class="row wrap"><label class="check"><input class="cl" type="checkbox"> Remove background noise from this clip</label>' +
        '<button data-a="dl" title="Save a copy of this audio on your computer">⬇ Save copy</button></div>';
      d.querySelector('.nm').value = c.name;
      d.querySelector('.st').value = fmtTime(c.start);
      d.querySelector('.vol').value = c.gain;
      d.querySelector('.orig').value = String(c.orig);
      d.querySelector('.cl').checked = !!c.clean;
      d.querySelector('.lp').checked = !!c.loop;
      d.querySelector('.fi').value = String(c.fin || 0);
      d.querySelector('.fo').value = String(c.fout || 0);
      list.appendChild(d);
    });
  }

  function bindList() {
    const list = $('audList');
    const clipOf = e => { const row = e.target.closest('.clip'); return row ? P().audio.clips[Number(row.dataset.i)] : null; };
    list.addEventListener('input', e => {
      const c = clipOf(e); if (!c) return;
      if (e.target.classList.contains('nm')) { c.name = e.target.value; changed(false); }
      if (e.target.classList.contains('vol')) { c.gain = Number(e.target.value); changed(false); playing.forEach(() => {}); resync(); }
    });
    list.addEventListener('change', e => {
      const c = clipOf(e); if (!c) return;
      if (e.target.classList.contains('st')) {
        const v = parseTime(e.target.value);
        if (isNaN(v)) e.target.value = fmtTime(c.start); else { c.start = clamp(v, 0, state.duration); e.target.value = fmtTime(c.start); changed(false); resync(); }
      }
      if (e.target.classList.contains('orig')) { c.orig = Number(e.target.value); changed(false); }
      if (e.target.classList.contains('cl')) { c.clean = e.target.checked; changed(false); }
      if (e.target.classList.contains('lp')) { c.loop = e.target.checked; changed(false); resync(); }
      if (e.target.classList.contains('fi')) { c.fin = Number(e.target.value); changed(false); resync(); }
      if (e.target.classList.contains('fo')) { c.fout = Number(e.target.value); changed(false); resync(); }
    });
    list.addEventListener('click', async e => {
      const c = clipOf(e); const a = e.target.dataset && e.target.dataset.a;
      if (!c || !a) return;
      if (a === 'now') { c.start = vid.currentTime; renderList(); changed(false); resync(); }
      if (a === 'del') {
        if (!confirm(`Remove “${c.name}”?`)) return;
        P().audio.clips = P().audio.clips.filter(x => x.id !== c.id);
        bufs.delete(c.id); missing.delete(c.id);
        delBlob(c.id).catch(() => {});
        renderList(); changed(false); resync();
      }
      if (a === 'dl') {
        const b = await getBlob(c.id).catch(() => null);
        if (!b) { alert('The audio data for this clip was not found.'); return; }
        const link = document.createElement('a');
        link.href = URL.createObjectURL(b);
        link.download = (c.name || 'audio').replace(/[^\p{L}\p{N} ._-]/gu, '') + '.' + (c.ext || 'webm');
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      }
    });
  }

  // ----- recording a voice-over while the video plays -----
  async function toggleRecord() {
    if (rec) { rec.stop(); return; }
    if (!state.file) { alert('Open a video first, so the voice can be placed on it.'); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false, channelCount: 1 } });
    } catch (e) { alert('The microphone could not be opened. Allow microphone access for this page (the icon near the address bar), and check that no other app is using it.'); return; }
    const chunks = [];
    const mr = new MediaRecorder(stream);
    const startAt = vid.currentTime;
    const wasMuted = vid.muted;
    const n = P().audio.clips.filter(c => c.rec).length + 1;
    mr.ondataavailable = ev => { if (ev.data && ev.data.size) chunks.push(ev.data); };
    mr.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      vid.removeEventListener('pause', onPause);
      vid.pause();
      vid.muted = wasMuted;
      rec = null;
      $('audRec').textContent = '● Record a voice-over';
      $('audRec').classList.remove('recording');
      $('syncBanner').hidden = true;
      const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
      if (blob.size > 1000) await addClip(blob, 'Voice-over ' + n, startAt, true);
    };
    const onPause = () => { if (rec) rec.stop(); };
    rec = mr;
    mr.start();
    if ($('audRecMute').checked) vid.muted = true;
    $('audRec').textContent = '■ Stop recording';
    $('audRec').classList.add('recording');
    const b = $('syncBanner');
    b.hidden = false;
    b.textContent = '● Recording… speak now. Press Stop (or pause the video) to finish. Headphones avoid echo.';
    vid.play();
    setTimeout(() => vid.addEventListener('pause', onPause), 300);
  }

  // ----- listen to the cleaned sound (15 s from the current position) -----
  async function listen() {
    const msg = $('audListenMsg');
    if (!state.file || !state.probe || !state.probe.ok) { msg.textContent = 'Open an MP4 video that has sound first.'; return; }
    const au = P().audio;
    vid.pause(); stopPreview();
    const t = vid.currentTime;
    const segs = getSegments(t, Math.min(t + 15, state.duration));
    const total = segs.reduce((a, x) => a + (x.e - x.s) / (x.speed || 1), 0);
    if (segs.some(x => x.kind !== 'card' && (!x.probe || !x.probe.ok))) { msg.textContent = 'The video files are still being read, or one is not open. Try again in a moment.'; return; }
    if (!total) { msg.textContent = 'Move the video to a part you are keeping, then try again.'; return; }
    msg.textContent = 'Cleaning 15 seconds…';
    try {
      const nch = audioChannels(segs, false);
      const t0 = performance.now();
      const r = await renderToBuffer({ probe: (segs.find(x => x.probe) || {}).probe, segments: segs, total, nch, settings: { clean: au.clean, wet: wetFor(au), level: au.level, origGain: 1 }, overlays: [] });
      const ctx = getAC();
      if (ctx.state === 'suspended') await ctx.resume();
      const buf = ctx.createBuffer(nch, r.len, SR);
      for (let c = 0; c < nch; c++) { const d = buf.getChannelData(c); let o = 0; for (const ch of r.chunks) { d.set(ch[c], o); o += ch[c].length; } }
      const src = ctx.createBufferSource();
      src.buffer = buf; src.connect(ctx.destination); src.start();
      msg.textContent = `Playing the cleaned sound (took ${((performance.now() - t0) / 1000).toFixed(1)} s to process 15 s).` + (au.clean || au.level ? '' : ' Tick “Remove background noise” or “Even out the volume” first to hear a difference.');
    } catch (e) { msg.textContent = 'Could not process the sound: ' + (e && e.message ? e.message : e); console.error(e); }
  }

  // ----- wiring -----
  function bind() {
    const au = () => P().audio;
    $('audOrigVol').oninput = e => { au().origVol = Number(e.target.value); lastVol = -1; changed(false); };
    $('audMute').onchange = e => { au().mute = e.target.checked; lastVol = -1; changed(false); };
    $('audClean').onchange = e => { au().clean = e.target.checked; changed(false); };
    $('audStrength').onchange = e => { au().strength = e.target.value; changed(false); };
    $('audLevel').onchange = e => { au().level = e.target.checked; changed(false); };
    $('audListen').onclick = listen;
    $('audAddFile').onclick = () => $('audFile').click();
    $('audFile').onchange = async e => {
      const f = e.target.files[0]; e.target.value = '';
      if (!f) return;
      if (!state.file) { alert('Open a video first.'); return; }
      await addClip(f, f.name.replace(/\.[^.]+$/, ''), vid.currentTime, false);
    };
    $('audRec').onclick = toggleRecord;
    bindList();
    vid.addEventListener('play', resync);
    vid.addEventListener('pause', stopPreview);
    vid.addEventListener('seeked', resync);
  }

  async function refresh() {
    const au = P().audio;
    $('audOrigVol').value = au.origVol;
    $('audMute').checked = au.mute;
    $('audClean').checked = au.clean;
    $('audStrength').value = au.strength;
    $('audLevel').checked = au.level;
    lastVol = -1;
    renderList();
    for (const c of au.clips) {
      if (bufs.has(c.id)) continue;
      try {
        const b = await getBlob(c.id);
        if (!b) throw new Error('missing');
        bufs.set(c.id, await decode(b));
        missing.delete(c.id);
      } catch (e) { missing.add(c.id); }
    }
    renderList();
  }

  // For the export: the inserted voices/music that are ready to use.
  function getOverlayInputs(segs) {
    const out = [];
    for (const c of P().audio.clips) {
      const b = bufs.get(c.id);
      if (!b) continue;
      const s = c.start < segs.reduce((x, g) => x + (g.e - g.s) / (g.speed || 1), 0) ? c.start : null;
      if (s === null) continue;
      out.push({ buffer: b, outStart: s, gain: c.gain, orig: c.orig, clean: c.clean, loop: !!c.loop, fin: c.fin || 0, fout: c.fout || 0 });
    }
    return out;
  }

  bind();
  return { refresh, tick, resync, stopPreview, getOverlayInputs, wetFor };
}
