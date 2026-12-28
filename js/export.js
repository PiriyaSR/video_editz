// Export engine: MP4/MOV (H.264 + AAC) -> edited MP4, entirely inside the browser.
// Pipeline: mp4box reads the sample table -> VideoDecoder (GPU) -> canvas (watermark, captions,
// layout) -> VideoEncoder (GPU) -> mp4-muxer -> file on disk. Audio is copied without re-encoding.
import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from '../lib/mp4-muxer.mjs';
import { renderFrame } from './render.js';
import { drawCard } from './cards.js';
import { makeReader, pickAudioCodec, encodeAudioTrack, SR } from './audio.js';
import { frameOverlays, isActive } from './overlays.js';
import { transitionAt } from './trans.js';
import { segDur } from './clips.js';
import { probeMKV, isMatroska } from './mkv.js';

const sleep = ms => ((typeof document !== 'undefined' && document.hidden)
  // a hidden tab slows timers to once a second; a message round-trip is not slowed that way
  ? new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); })
  : new Promise(r => setTimeout(r, ms)));

// ---------- reading the file ----------

// MP4 / MOV / MKV / WebM: find out what is inside, and whether this computer can decode it
export async function probeAny(file) {
  let pr;
  try {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    pr = isMatroska(head) ? await probeMKV(file) : await probeMP4(file);
  } catch (e) { return { ok: false, reason: e.message || String(e) }; }
  if (pr.ok && window.VideoDecoder) {
    const v = pr.video;
    const r = await VideoDecoder.isConfigSupported({ codec: v.codec, codedWidth: v.codedW, codedHeight: v.codedH, description: v.description }).catch(() => ({ supported: false }));
    if (!r.supported) return { ...pr, ok: false, reason: `This browser cannot decode this video (${v.codec.split('.')[0].toUpperCase()}) for export. It may still preview. ${/^hev|^hvc/.test(v.codec) ? 'For HEVC, Windows needs the "HEVC Video Extensions" and a recent graphics driver.' : ''}`.trim() };
  }
  return pr;
}

export async function probeMP4(file) {
  if (typeof MP4Box === 'undefined') return { ok: false, reason: 'The MP4 reader library did not load.' };
  const mp4 = MP4Box.createFile();
  let ready = false;
  const info = await new Promise((resolve, reject) => {
    mp4.onError = e => reject(new Error('Could not read this file as MP4/MOV (' + e + ')'));
    mp4.onReady = i => { ready = true; resolve(i); };
    (async () => {
      try {
        const CH = 4 * 1024 * 1024;
        let offset = 0;
        while (!ready && offset < file.size) {
          const buf = await file.slice(offset, offset + CH).arrayBuffer();
          buf.fileStart = offset;
          const next = mp4.appendBuffer(buf);
          offset = (typeof next === 'number' && next > offset) ? next : offset + buf.byteLength;
        }
        if (!ready) reject(new Error('This does not look like an MP4/MOV file.'));
      } catch (e) { reject(e); }
    })();
  }).catch(e => ({ error: e }));

  if (info.error) return { ok: false, reason: info.error.message };

  const vInfo = info.videoTracks && info.videoTracks[0];
  if (!vInfo) return { ok: false, reason: 'No video track found.' };
  const vTrak = mp4.getTrackById(vInfo.id);
  const entry = vTrak.mdia.minf.stbl.stsd.entries[0];
  const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
  let description;
  if (box) {
    const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    box.write(ds);
    description = new Uint8Array(ds.buffer, 8);
  }
  const m = vTrak.tkhd.matrix;
  let rotation = Math.round(Math.atan2(m[1], m[0]) * 180 / Math.PI);
  if (rotation < 0) rotation += 360;
  if (![0, 90, 180, 270].includes(rotation)) rotation = 0;

  const vTs = vTrak.samples[0] ? vTrak.samples[0].timescale : vInfo.timescale;
  const codedW = entry.width, codedH = entry.height;
  const swap = rotation === 90 || rotation === 270;
  const video = {
    id: vInfo.id,
    codec: vInfo.codec,
    timescale: vTs,
    offset: editOffset(vTrak, vTs),
    samples: vTrak.samples,
    description,
    codedW, codedH,
    rotation,
    dispW: swap ? codedH : codedW,
    dispH: swap ? codedW : codedH,
    duration: vInfo.duration / vInfo.timescale,
  };

  let audio = null;
  const aInfo = info.audioTracks && info.audioTracks[0];
  if (aInfo) {
    const aTrak = mp4.getTrackById(aInfo.id);
    const aEntry = aTrak.mdia.minf.stbl.stsd.entries[0];
    let asc;
    try { asc = new Uint8Array(aEntry.esds.esd.descs[0].descs[0].data); } catch (e) { asc = null; }
    audio = {
      id: aInfo.id,
      codec: aInfo.codec,
      timescale: aTrak.samples[0] ? aTrak.samples[0].timescale : aInfo.timescale,
      offset: editOffset(aTrak, aTrak.samples[0] ? aTrak.samples[0].timescale : aInfo.timescale),
      samples: aTrak.samples,
      channels: aInfo.audio ? aInfo.audio.channel_count : 2,
      sampleRate: aInfo.audio ? aInfo.audio.sample_rate : 44100,
      asc,
      isAAC: /^mp4a\.40\./.test(aInfo.codec) && !!asc,
    };
  }

  const fps = video.samples.length / Math.max(0.001, video.duration);
  const notes = [];
  if (audio && !audio.isAAC) notes.push('Audio is not AAC, so it cannot be copied (the export would have no sound).');
  return { ok: true, video, audio, fps, notes, file };
}

// Some files (B-frames, AAC priming) carry an "edit list" that shifts where playback starts.
// The preview player honours it, so the export must too.
function editOffset(trak, timescale) {
  try {
    const e = trak.edts && trak.edts.elst && trak.edts.elst.entries;
    const first = e && e.find(x => x.media_time >= 0);
    return first ? first.media_time / timescale : 0;
  } catch (err) { return 0; }
}

// ---------- inset video (picture-in-picture) reader ----------
// Decodes one extra video file in step with the export and hands out the frame that belongs to a source time.
// Times asked for must only go forward (a jump back simply starts again from the nearest key frame).
class PipFeed {
  constructor(probe, onError) {
    this.p = probe; this.v = probe.video; this.q = []; this.ptr = 0; this.last = -1; this.eof = false;
    this.read = makeReader(probe.file); this.onError = onError;
    this.order = null;
    this.dec = new VideoDecoder({ output: f => this.q.push(f), error: e => onError(e) });
    this.dec.configure({ codec: this.v.codec, codedWidth: this.v.codedW, codedHeight: this.v.codedH, description: this.v.description });
    this.duration = this.v.duration;
  }
  timeOf(f) { return f.timestamp / 1e6 - this.v.offset; }
  _clear() { for (const f of this.q) { try { f.close(); } catch (e) { /* ignore */ } } this.q = []; }
  async _restart(t) {
    const S = this.v.samples, ts = this.v.timescale, offTs = this.v.offset * ts, target = t * ts;
    // the last sample (display order) at or before t, then back up to a key frame
    let best = -1, bc = -Infinity;
    for (let i = 0; i < S.length; i++) { const c = S[i].cts - offTs; if (c <= target + 1 && c > bc) { bc = c; best = i; } }
    if (best < 0) best = 0;
    while (best > 0 && !S[best].is_sync) best--;
    try { await this.dec.flush(); } catch (e) { /* ignore */ }
    this._clear();
    this.dec.reset();
    this.dec.configure({ codec: this.v.codec, codedWidth: this.v.codedW, codedHeight: this.v.codedH, description: this.v.description });
    this.ptr = best; this.eof = false;
  }
  async frameAt(t) {
    if (this.last < 0 || t < this.last - 0.3) await this._restart(t);
    this.last = t;
    const S = this.v.samples, ts = this.v.timescale;
    for (;;) {
      if (this.q.length && this.timeOf(this.q[this.q.length - 1]) > t) break; // we have a frame past the wanted time
      if (this.ptr >= S.length) {
        if (!this.eof) { await this.dec.flush(); this.eof = true; continue; }
        break;
      }
      let n = 0;
      while (this.ptr < S.length && n < 6 && this.dec.decodeQueueSize < 12) {
        const s = S[this.ptr++];
        const data = await this.read(s.offset, s.size);
        this.dec.decode(new EncodedVideoChunk({
          type: s.is_sync ? 'key' : 'delta', timestamp: Math.round(s.cts * 1e6 / ts),
          duration: Math.round(s.duration * 1e6 / ts), data: data.slice(),
        }));
        n++;
      }
      await sleep(1);
    }
    // keep only the newest frame that is not after t (and anything newer)
    let k = -1;
    for (let i = 0; i < this.q.length; i++) if (this.timeOf(this.q[i]) <= t + 0.0005) k = i;
    if (k > 0) for (const f of this.q.splice(0, k)) f.close();
    return this.q[0] || null;
  }
  close() { try { this._clear(); this.dec.close(); } catch (e) { /* ignore */ } }
}

// ---------- the export ----------

export async function exportVideo(opts) {
  const {
    probe, segments, W, H, project, resources,
    bitrate, maxFps, keepAudio, target, fileHandle, onProgress, onStage, signal, audioPlan, cardImages, pipProbes,
  } = opts;
  let v = probe ? probe.video : null; // probe is null when the project has only title cards / pictures
  const plan = audioPlan || { mode: keepAudio ? 'copy' : 'none' };
  const a0 = (plan.mode === 'copy' && probe && probe.audio && probe.audio.isAAC) ? probe.audio : null;
  let a = a0; // the sound track of the video being read right now (when copying the sound)
  let procPick = null;
  if (plan.mode === 'process') procPick = await pickAudioCodec(plan.nch);

  if (!window.VideoDecoder || !window.VideoEncoder) throw new Error('This browser has no WebCodecs. Please use Chrome or Edge.');

  const decCfgOf = p => ({ codec: p.video.codec, codedWidth: p.video.codedW, codedHeight: p.video.codedH, description: p.video.description });
  for (const p of new Set(segments.filter(x => x.kind !== 'card').map(x => x.probe || probe))) {
    const sup = await VideoDecoder.isConfigSupported(decCfgOf(p)).catch(() => ({ supported: false }));
    if (!sup.supported) {
      throw new Error(`This computer cannot decode the format of "${p.file.name}" (${p.video.codec}). If it is a phone video, set the camera to "Most compatible" (H.264).`);
    }
  }

  // pick an encoder configuration the machine supports
  const bigFrame = W * H > 2300000;
  const codecs = bigFrame ? ['avc1.640033', 'avc1.64002A'] : ['avc1.64002A', 'avc1.4D4028', 'avc1.42E01F'];
  let encCfg = null;
  for (const hw of ['prefer-hardware', 'prefer-software']) {
    for (const codec of codecs) {
      const cfg = {
        codec, width: W, height: H, bitrate: Math.round(bitrate),
        framerate: Math.min(maxFps || 999, Math.max(1, Math.round(probe ? probe.fps : 30))),
        hardwareAcceleration: hw, avc: { format: 'avc' }, latencyMode: 'quality',
      };
      const s = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
      if (s.supported) { encCfg = s.config ? { ...cfg, ...s.config } : cfg; encCfg.hardwareAcceleration = hw; break; }
    }
    if (encCfg) break;
  }
  if (!encCfg) throw new Error('This browser cannot encode H.264 video here.');

  // output target
  let outTarget, writable = null, fastStart;
  if (target === 'file') {
    writable = await fileHandle.createWritable();
    outTarget = new FileSystemWritableFileStreamTarget(writable, { chunkSize: 8 * 1024 * 1024 });
    fastStart = false;
  } else {
    outTarget = new ArrayBufferTarget();
    fastStart = 'in-memory';
  }
  const muxer = new Muxer({
    target: outTarget,
    video: { codec: 'avc', width: W, height: H },
    audio: a ? { codec: 'aac', numberOfChannels: a.channels, sampleRate: a.sampleRate }
      : procPick ? { codec: procPick.name, numberOfChannels: plan.nch, sampleRate: SR } : undefined,
    fastStart,
    firstTimestampBehavior: 'cross-track-offset',
  });

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext('2d', { alpha: false });

  let failure = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => { try { muxer.addVideoChunk(chunk, meta); } catch (e) { failure = failure || e; } },
    error: e => { failure = failure || e; },
  });
  encoder.configure(encCfg);

  // inset videos
  const feeds = new Map();
  const closeFeeds = () => { for (const f of feeds.values()) f.close(); feeds.clear(); };
  for (const o of project.overlays || []) {
    if (o.type !== 'pip' || o.start >= segments.reduce((q, x) => q + segDur(x), 0)) continue;
    const pr = pipProbes && pipProbes.get(o.src);
    if (!pr || !pr.ok) continue;
    const sup = await VideoDecoder.isConfigSupported({ codec: pr.video.codec, codedWidth: pr.video.codedW, codedHeight: pr.video.codedH, description: pr.video.description }).catch(() => ({ supported: false }));
    if (!sup.supported) throw new Error(`This computer cannot decode the inset video "${pr.file.name}" (${pr.video.codec}).`);
    feeds.set(o.id, new PipFeed(pr, e => { failure = failure || e; }));
  }
  const hasPip = feeds.size > 0;
  const overlaysSync = T => frameOverlays(project, T, () => null, cardImages || new Map());
  async function overlaysFor(T) {
    const got = new Map();
    for (const o of project.overlays || []) {
      const fd = feeds.get(o.id);
      if (!fd || !isActive(o, T)) continue;
      const f = await fd.frameAt(Math.max(0, Math.min(o.srcIn + (T - o.start), fd.duration - 0.001)));
      if (f) got.set(o.id, { src: f, w: fd.v.dispW, h: fd.v.dispH, rot: fd.v.rotation });
    }
    return frameOverlays(project, T, o => got.get(o.id) || null, cardImages || new Map());
  }
  let chain = Promise.resolve(), pending = 0;
  const nextCanvas = new OffscreenCanvas(W, H), nextCtx = nextCanvas.getContext('2d');
  function trFor(T) {
    const tr = transitionAt(project, T);
    if (tr && tr.type === 'dissolve') {
      const n = tr.next;
      drawCard(nextCtx, W, H, n.card, n.in / Math.max(0.001, n.card.dur || (n.out - n.in)), cardImages);
      tr.nextCv = nextCanvas;
    }
    return tr;
  }

  const decoder = probe ? new VideoDecoder({ output: onFrame, error: e => { failure = failure || e; } }) : null;
  let curProbe = probe;
  if (decoder) decoder.configure(decCfgOf(probe));

  const vReaders = new Map(), aReaders = new Map();
  const readerFor = (m, f) => { if (!m.has(f)) m.set(f, makeReader(f)); return m.get(f); };
  let readVideo = probe ? readerFor(vReaders, probe.file) : null;
  let readAudio = probe ? readerFor(aReaders, probe.file) : null;
  const total = segments.reduce((s, x) => s + segDur(x), 0);
  const t0 = performance.now();
  let outOffset = 0;               // seconds, start of the current segment on the output timeline
  let seg = null;
  let lastKeyUs = -1e12, lastOutUs = -1e12, framesOut = 0;
  const minGapUs = maxFps ? (1e6 / maxFps) * 0.9 : 0;
  let firstAudioMeta = a0 ? { decoderConfig: { codec: a0.codec, numberOfChannels: a0.channels, sampleRate: a0.sampleRate, description: a0.asc } } : null;
  let aPtr = 0, aEnd = 0;

  function onFrame(frame) {
    if (!hasPip) { handle(frame); return; }
    pending++;
    chain = chain.then(() => handle(frame)).catch(e => { failure = failure || e; }).then(() => { pending--; });
  }
  async function handle(frame) {
    try {
      const startUs = seg.s * 1e6, endUs = seg.e * 1e6;
      const tsUs = frame.timestamp - v.offset * 1e6;
      if (tsUs < startUs - 500 || tsUs >= endUs) return;
      const sp = seg.speed || 1;
      const outUs = Math.round((tsUs - startUs) / sp + outOffset * 1e6);
      const gap = sp > 1 ? Math.max(minGapUs, 1e6 / (encCfg.framerate || 30) * 0.9) : minGapUs;
      if (gap && outUs - lastOutUs < gap) return;
      const T = outUs / 1e6;
      const ovs = hasPip ? await overlaysFor(T) : overlaysSync(T);
      renderFrame(ctx, W, H, frame, v.dispW, v.dispH, v.rotation, project, resources, T, ovs, trFor(T));
      const vf = new VideoFrame(canvas, { timestamp: outUs, duration: frame.duration ? Math.round(frame.duration / sp) : undefined });
      const key = outUs - lastKeyUs >= 2e6;
      if (key) lastKeyUs = outUs;
      encoder.encode(vf, { keyFrame: key });
      vf.close();
      lastOutUs = outUs;
      framesOut++;
    } catch (e) { failure = failure || e; }
    finally { frame.close(); }
  }

  function pumpAudio(untilOutSec) {
    if (!a) return;
    const ts = a.timescale;
    while (aPtr < aEnd) {
      const s = a.samples[aPtr];
      const tSec = s.cts / ts - a.offset;
      const outSec = tSec - seg.s + outOffset;
      if (outSec > untilOutSec) break;
      aPtr++;
      queueAudioSample(s, tSec, ts);
    }
  }
  const pendingAudio = [];
  function queueAudioSample(s, tSec, ts) {
    pendingAudio.push([s, tSec, ts]);
  }
  async function flushAudioQueue() {
    while (pendingAudio.length) {
      const [s, tSec, ts] = pendingAudio.shift();
      const data = await readAudio(s.offset, s.size);
      const dur = s.duration / ts;
      let outSec = tSec - seg.s + outOffset;
      if (outSec < outOffset) outSec = outOffset;
      muxer.addAudioChunkRaw(new Uint8Array(data), 'key', Math.round(outSec * 1e6), Math.round(dur * 1e6), firstAudioMeta || undefined);
      firstAudioMeta = null;
    }
  }

  // A title card / picture slide: no video file, the frames are drawn from the card description.
  const cardCanvas = new OffscreenCanvas(W, H), cardCtx = cardCanvas.getContext('2d');
  const outFps = encCfg.framerate || 30;
  async function runCard(sg) {
    const d = sg.e - sg.s, n = Math.max(1, Math.round(d * outFps));
    for (let i = 0; i < n; i++) {
      if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (failure) throw failure;
      while (encoder.encodeQueueSize > 16 && !failure) await sleep(2);
      const local = i / outFps, outUs = Math.round((outOffset + local) * 1e6);
      drawCard(cardCtx, W, H, sg.card, (sg.s + local) / Math.max(0.001, sg.card.dur || d), cardImages);
      const ovs = hasPip ? await overlaysFor(outOffset + local) : overlaysSync(outOffset + local);
      renderFrame(ctx, W, H, cardCanvas, W, H, 0, project, resources, outOffset + local, ovs, trFor(outOffset + local));
      const vf = new VideoFrame(canvas, { timestamp: outUs, duration: Math.round(1e6 / outFps) });
      const key = outUs - lastKeyUs >= 2e6;
      if (key) lastKeyUs = outUs;
      encoder.encode(vf, { keyFrame: key });
      vf.close();
      lastOutUs = outUs; framesOut++;
      if (i % 15 === 0 && onProgress) { onProgress({ done: Math.min(total, outOffset + local), total, elapsed: (performance.now() - t0) / 1000 }); await sleep(0); }
    }
    outOffset += d;
  }

  async function runSegment(sg) {
    if (sg.kind === 'card') { await runCard(sg); return; }
    seg = sg;
    const sp = sg.probe || probe;
    v = sp.video;
    a = a0 ? sp.audio : null;
    readVideo = readerFor(vReaders, sp.file);
    readAudio = readerFor(aReaders, sp.file);
    if (sp !== curProbe) { curProbe = sp; decoder.configure(decCfgOf(sp)); }
    const ts = v.timescale;
    const startTs = sg.s * ts, endTs = sg.e * ts;
    const offTs = v.offset * ts;
    const S = v.samples;

    // first sample (in display order) at/after the start, then back up to a key frame
    let i0 = -1, best = Infinity;
    for (let i = 0; i < S.length; i++) {
      if (S[i].cts - offTs >= startTs - 1 && S[i].cts < best) { best = S[i].cts; i0 = i; }
    }
    if (i0 < 0) return;
    let j = i0;
    while (j > 0 && !S[j].is_sync) j--;

    if (a) {
      const at = a.timescale;
      aPtr = 0;
      while (aPtr < a.samples.length && (a.samples[aPtr].cts + a.samples[aPtr].duration) / at - a.offset <= sg.s) aPtr++;
      aEnd = aPtr;
      while (aEnd < a.samples.length && a.samples[aEnd].cts / at - a.offset < sg.e) aEnd++;
    }

    for (let k = j; k < S.length && S[k].dts < endTs + offTs; k++) {
      if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (failure) throw failure;
      const s = S[k];
      while ((decoder.decodeQueueSize > 16 || encoder.encodeQueueSize > 16 || pending > 6) && !failure) await sleep(2);
      const data = await readVideo(s.offset, s.size);
      decoder.decode(new EncodedVideoChunk({
        type: s.is_sync ? 'key' : 'delta',
        timestamp: Math.round(s.cts * 1e6 / ts),
        duration: Math.round(s.duration * 1e6 / ts),
        data: data.slice(),            // own copy: the cached window gets replaced
      }));
      if (a) {
        pumpAudio((s.dts / ts - v.offset) - sg.s + outOffset);
        await flushAudioQueue();
      }
      if (k % 15 === 0 && onProgress) {
        const done = Math.max(0, Math.min(total, outOffset + (s.cts / ts - v.offset - sg.s) / (sg.speed || 1)));
        onProgress({ done, total, elapsed: (performance.now() - t0) / 1000 });
        await sleep(0);
      }
    }
    await decoder.flush();
    await chain;
    if (failure) throw failure;
    if (a) { pumpAudio(Infinity); await flushAudioQueue(); }
    outOffset += segDur(sg);
  }

  try {
    for (const sg of segments) await runSegment(sg);
    if (failure) throw failure;
    await encoder.flush();
    if (failure) throw failure;
    if (procPick) {
      onStage && onStage('Processing the sound…');
      await encodeAudioTrack({
        muxer, pick: procPick, nch: plan.nch, signal,
        pipeline: {
          probe, segments, total, settings: plan.settings, overlays: plan.overlays,
          onProgress: (d, t) => onProgress && onProgress({ done: d, total: t, elapsed: (performance.now() - t0) / 1000, stage: 'sound' }),
        },
      });
    }
    muxer.finalize();
    if (writable) await writable.close();
  } catch (e) {
    closeFeeds();
    try { if (decoder) decoder.close(); } catch (_) { /* ignore */ }
    try { encoder.close(); } catch (_) { /* ignore */ }
    if (writable) { try { await writable.abort(); } catch (_) { /* ignore */ } }
    throw e;
  }
  closeFeeds();
  try { if (decoder) decoder.close(); encoder.close(); } catch (_) { /* ignore */ }

  const elapsed = (performance.now() - t0) / 1000;
  onProgress && onProgress({ done: total, total, elapsed });
  const result = {
    seconds: elapsed, videoSeconds: total, speed: total / Math.max(0.001, elapsed),
    frames: framesOut, hardware: encCfg.hardwareAcceleration, codec: encCfg.codec,
    audioKept: !!a || !!procPick, audioCodec: procPick ? procPick.name : (a ? 'aac' : null),
    audioWanted: plan.mode !== 'none',
  };
  if (target !== 'file') result.blob = new Blob([outTarget.buffer], { type: 'video/mp4' });
  else result.bytes = null;
  return result;
}
