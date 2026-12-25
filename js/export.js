// Export engine: MP4/MOV (H.264 + AAC) -> edited MP4, entirely inside the browser.
// Pipeline: mp4box reads the sample table -> VideoDecoder (GPU) -> canvas (watermark, captions,
// layout) -> VideoEncoder (GPU) -> mp4-muxer -> file on disk. Audio is copied without re-encoding.
import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from '../lib/mp4-muxer.mjs';
import { renderFrame } from './render.js';
import { drawCard } from './cards.js';
import { makeReader, pickAudioCodec, encodeAudioTrack, SR } from './audio.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- reading the file ----------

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

// ---------- the export ----------

export async function exportVideo(opts) {
  const {
    probe, segments, W, H, project, resources,
    bitrate, maxFps, keepAudio, target, fileHandle, onProgress, onStage, signal, audioPlan, cardImages,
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

  const decoder = probe ? new VideoDecoder({ output: onFrame, error: e => { failure = failure || e; } }) : null;
  let curProbe = probe;
  if (decoder) decoder.configure(decCfgOf(probe));

  const vReaders = new Map(), aReaders = new Map();
  const readerFor = (m, f) => { if (!m.has(f)) m.set(f, makeReader(f)); return m.get(f); };
  let readVideo = probe ? readerFor(vReaders, probe.file) : null;
  let readAudio = probe ? readerFor(aReaders, probe.file) : null;
  const total = segments.reduce((s, x) => s + (x.e - x.s), 0);
  const t0 = performance.now();
  let outOffset = 0;               // seconds, start of the current segment on the output timeline
  let seg = null;
  let lastKeyUs = -1e12, lastOutUs = -1e12, framesOut = 0;
  const minGapUs = maxFps ? (1e6 / maxFps) * 0.9 : 0;
  let firstAudioMeta = a0 ? { decoderConfig: { codec: a0.codec, numberOfChannels: a0.channels, sampleRate: a0.sampleRate, description: a0.asc } } : null;
  let aPtr = 0, aEnd = 0;

  function onFrame(frame) {
    try {
      const startUs = seg.s * 1e6, endUs = seg.e * 1e6;
      const tsUs = frame.timestamp - v.offset * 1e6;
      if (tsUs < startUs - 500 || tsUs >= endUs) return;
      const outUs = Math.round((tsUs - startUs) + outOffset * 1e6);
      if (minGapUs && outUs - lastOutUs < minGapUs) return;
      renderFrame(ctx, W, H, frame, v.dispW, v.dispH, v.rotation, project, resources, outUs / 1e6);
      const vf = new VideoFrame(canvas, { timestamp: outUs, duration: frame.duration || undefined });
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
      renderFrame(ctx, W, H, cardCanvas, W, H, 0, project, resources, outOffset + local);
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
      while ((decoder.decodeQueueSize > 16 || encoder.encodeQueueSize > 16) && !failure) await sleep(2);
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
        const done = Math.max(0, Math.min(total, outOffset + (s.cts / ts - v.offset - sg.s)));
        onProgress({ done, total, elapsed: (performance.now() - t0) / 1000 });
        await sleep(0);
      }
    }
    await decoder.flush();
    if (a) { pumpAudio(Infinity); await flushAudioQueue(); }
    outOffset += sg.e - sg.s;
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
    try { if (decoder) decoder.close(); } catch (_) { /* ignore */ }
    try { encoder.close(); } catch (_) { /* ignore */ }
    if (writable) { try { await writable.abort(); } catch (_) { /* ignore */ } }
    throw e;
  }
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
