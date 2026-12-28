// Audio engine: decode -> (noise removal) -> (even out volume) -> mix inserted voices/music -> encode.
// Everything is streamed in small pieces, so a 45+ minute lecture never has to fit in memory at once.
import { Muxer, ArrayBufferTarget, FileSystemWritableFileStreamTarget } from '../lib/mp4-muxer.mjs';

import { TimeStretch } from './stretch.js';
export const SR = 48000; // all processing happens at 48 kHz (what the noise-removal model needs)
const sleep = ms => ((typeof document !== 'undefined' && document.hidden)
  // a hidden tab slows timers to once a second; a message round-trip is not slowed that way
  ? new Promise(r => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); })
  : new Promise(r => setTimeout(r, ms)));
const abortErr = () => new DOMException('Cancelled', 'AbortError');

// ---------------------------------------------------------------- reading the file

export function makeReader(file) {
  let base = -1, buf = null;
  const WIN = 8 * 1024 * 1024;
  return async function read(offset, size) {
    if (!buf || offset < base || offset + size > base + buf.byteLength) {
      const len = Math.max(WIN, size);
      base = offset;
      buf = new Uint8Array(await file.slice(offset, offset + len).arrayBuffer());
    }
    return buf.subarray(offset - base, offset - base + size);
  };
}

function concat(parts, total) {
  if (parts.length === 1) return parts[0];
  const out = new Float32Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ---------------------------------------------------------------- noise removal (RNNoise)

let rnnPromise = null;
export function loadRNNoise() {
  if (!rnnPromise) {
    rnnPromise = import('../lib/rnnoise-sync.js').then(async m => {
      const mod = m.default();
      if (mod && mod.ready) await mod.ready;
      return mod;
    });
  }
  return rnnPromise;
}

// Works on 48 kHz mono audio, 480 samples (10 ms) at a time. Streaming: push() returns whatever
// is ready; flush() returns the rest at the end. The model delays the sound by about 20 ms; that
// delay is removed here, so the cleaned voice stays lined up with the picture.
const RNN_DELAY = 960;
export class Cleaner {
  constructor(mod, wet = 1) {
    this.m = mod;
    this.wet = wet;
    this.st = mod._rnnoise_create(0);
    this.inP = mod._malloc(480 * 4);
    this.outP = mod._malloc(480 * 4);
    this.q = new Float32Array(480);
    this.n = 0;
    this.skip = RNN_DELAY;
    this.inCount = 0;
    this.kept = 0;
    this.dry = new Fifo();
  }
  _frame() {
    const H = this.m.HEAPF32, ip = this.inP >> 2, op = this.outP >> 2;
    const q = this.q;
    for (let k = 0; k < 480; k++) H[ip + k] = q[k] * 32768;
    this.m._rnnoise_process_frame(this.st, this.outP, this.inP);
    const o = new Float32Array(480);
    for (let k = 0; k < 480; k++) o[k] = H[op + k] / 32768;
    return o;
  }
  _run(x) {
    const outs = [];
    let total = 0, i = 0;
    while (i < x.length) {
      const take = Math.min(480 - this.n, x.length - i);
      this.q.set(x.subarray(i, i + take), this.n);
      this.n += take; i += take;
      if (this.n === 480) { outs.push(this._frame()); total += 480; this.n = 0; }
    }
    return outs.length ? concat(outs, total) : new Float32Array(0);
  }
  _finish(o) {
    if (this.skip > 0) { const d = Math.min(this.skip, o.length); o = o.subarray(d); this.skip -= d; }
    this.kept += o.length;
    if (this.kept > this.inCount) { o = o.subarray(0, Math.max(0, o.length - (this.kept - this.inCount))); this.kept = this.inCount; }
    if (this.wet < 1 && o.length) {
      const d = this.dry.pull(o.length), w = this.wet;
      const r = new Float32Array(o.length);
      for (let i = 0; i < r.length; i++) r[i] = o[i] * w + d[i] * (1 - w);
      return r;
    }
    return o;
  }
  push(x) {
    this.inCount += x.length;
    if (this.wet < 1) this.dry.push(Float32Array.from(x));
    return this._finish(this._run(x));
  }
  flush() {
    const fed = Math.ceil((this.inCount + RNN_DELAY) / 480) * 480;
    const zeros = new Float32Array(fed - this.inCount);
    return this._finish(this._run(zeros));
  }
  destroy() {
    try { this.m._rnnoise_destroy(this.st); this.m._free(this.inP); this.m._free(this.outP); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------- resampling (streaming, linear)

export class Resampler {
  constructor(inRate, outRate) { this.step = inRate / outRate; this.same = inRate === outRate; this.prev = null; this.pos = 1; }
  push(x) {
    if (this.same || !x.length) return x;
    if (this.prev === null) { this.prev = x[0]; this.pos = 1; }
    const len = x.length + 1;
    const at = i => (i === 0 ? this.prev : x[i - 1]);
    const out = [];
    let pos = this.pos;
    while (pos + 1 <= len - 1 + 1e-9 && Math.floor(pos) + 1 < len) {
      const i = Math.floor(pos), f = pos - i;
      const a = at(i), b = at(i + 1);
      out.push(a + (b - a) * f);
      pos += this.step;
    }
    this.pos = pos - (len - 1);
    this.prev = x[x.length - 1];
    return Float32Array.from(out);
  }
}

// ---------------------------------------------------------------- even out the volume

export class Leveler {
  // Learns the speaking level only while someone is actually speaking, so quiet gaps and
  // background hiss never make the next sentence jump in volume.
  constructor(target = 0.1) { this.e = -1; this.g = 1; this.target = target; this.k = 1 / (0.25 * SR); }
  process(chans) {
    const n = chans[0].length, nch = chans.length;
    let i = 0;
    while (i < n) {
      const m = Math.min(64, n - i);
      let sum = 0;
      for (let j = 0; j < m; j++) {
        let s = 0;
        for (let c = 0; c < nch; c++) s += chans[c][i + j];
        s /= nch;
        sum += s * s;
      }
      const blockE = sum / m;
      if (blockE > 1e-4) { // louder than about -40 dB: counts as speech
        if (this.e < 0) this.e = blockE;
        else this.e += (blockE - this.e) * Math.min(1, this.k * m);
      }
      let gT = this.g;
      if (this.e > 0) gT = Math.min(6, Math.max(0.4, this.target / Math.sqrt(this.e)));
      const a = gT < this.g ? 0.06 : 0.004;
      const g0 = this.g, g1 = g0 + (gT - g0) * a;
      for (let j = 0; j < m; j++) {
        const g = g0 + (g1 - g0) * (j + 1) / m;
        for (let c = 0; c < nch; c++) chans[c][i + j] *= g;
      }
      this.g = g1;
      i += m;
    }
  }
}

function softLimit(x) {
  const a = x < 0 ? -x : x;
  if (a < 0.9) return x;
  const y = 0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1);
  return x < 0 ? -y : y;
}

// ---------------------------------------------------------------- mixing

class Mixer {
  constructor(nch, totalSamples, origGain, overlays, sink) {
    this.nch = nch; this.total = totalSamples; this.pos = 0;
    this.origGain = origGain; this.sink = sink;
    this.ov = overlays.map(o => { const len = o.ch[0].length; return { ...o, len, end: o.loop ? Math.max(o.start + len, totalSamples) : o.start + len }; });
    this.R = Math.round(0.025 * SR);
  }
  write(chans) {
    let n = chans[0].length;
    if (this.pos + n > this.total) n = this.total - this.pos;
    if (n <= 0) return;
    const p0 = this.pos, R = this.R;
    const duck = new Float32Array(n).fill(this.origGain);
    for (const o of this.ov) {
      if (o.orig >= 1) continue;
      const a = Math.max(p0, o.start - R), b = Math.min(p0 + n, o.end + R);
      for (let s = a; s < b; s++) {
        const r = Math.max(0, Math.min(1, Math.min((s - (o.start - R)) / R, (o.end + R - s) / R)));
        const f = this.origGain * (1 - (1 - o.orig) * r);
        if (f < duck[s - p0]) duck[s - p0] = f;
      }
    }
    const out = [];
    for (let c = 0; c < this.nch; c++) {
      const src = chans[c], o = new Float32Array(n);
      for (let i = 0; i < n; i++) o[i] = src[i] * duck[i];
      for (const ov of this.ov) {
        const a = Math.max(p0, ov.start), b = Math.min(p0 + n, ov.end);
        if (b <= a) continue;
        const oc = ov.ch[c], g = ov.gain;
        for (let s = a; s < b; s++) {
          let v = oc[ov.loop ? (s - ov.start) % ov.len : s - ov.start] * g;
          if (ov.finS) { const k = (s - ov.start) / ov.finS; if (k < 1) v *= k; }
          if (ov.foutS) { const k = (ov.end - s) / ov.foutS; if (k < 1) v *= Math.max(0, k); }
          o[s - p0] += v;
        }
      }
      for (let i = 0; i < n; i++) o[i] = softLimit(o[i]);
      out.push(o);
    }
    this.sink.write(out);
    this.pos += n;
  }
  finish() {
    while (this.pos < this.total) {
      const n = Math.min(SR, this.total - this.pos);
      this.write(Array.from({ length: this.nch }, () => new Float32Array(n)));
    }
  }
}

// Prepare inserted voices/music: match channel count, optionally clean, add tiny fades.
export async function prepareOverlays(inputs, nch, wet, totalSamples) {
  const mod = inputs.some(i => i.clean) ? await loadRNNoise() : null;
  const res = [];
  for (const inp of inputs) {
    const b = inp.buffer;
    const start = Math.round(inp.outStart * SR);
    if (start >= totalSamples) continue;
    const chans = [];
    for (let c = 0; c < nch; c++) {
      let x;
      if (nch === 1 && b.numberOfChannels > 1) {
        x = new Float32Array(b.length);
        for (let k = 0; k < b.numberOfChannels; k++) { const d = b.getChannelData(k); for (let i = 0; i < b.length; i++) x[i] += d[i] / b.numberOfChannels; }
      } else x = Float32Array.from(b.getChannelData(Math.min(c, b.numberOfChannels - 1)));
      if (inp.clean && mod) {
        const cl = new Cleaner(mod, wet);
        x = concat([cl.push(x), cl.flush()].filter(p => p.length), x.length) || x;
        cl.destroy();
      }
      const f = Math.min(240, x.length >> 1);
      for (let i = 0; i < f; i++) { const k = i / f; x[i] *= k; x[x.length - 1 - i] *= k; }
      chans.push(x);
    }
    res.push({ ch: chans, start, gain: inp.gain, orig: inp.orig, loop: !!inp.loop, finS: Math.round((inp.fin || 0) * SR), foutS: Math.round((inp.fout || 0) * SR) });
  }
  return res;
}

// ---------------------------------------------------------------- the pipeline

// settings: { clean, wet, level, origGain }   overlays: from prepareOverlays   sink: { write(chans), end(), busy?() }
export async function runAudioPipeline({ probe, segments, total, settings, overlays, nch, sink, onProgress, signal }) {
  const totalSamples = Math.round(total * SR);
  const mixer = new Mixer(nch, totalSamples, settings.origGain ?? 1, overlays || [], sink);
  const mod = settings.clean ? await loadRNNoise() : null;
  const cleaners = mod ? Array.from({ length: nch }, () => new Cleaner(mod, settings.wet ?? 1)) : null;
  const leveler = settings.level ? new Leveler() : null;

  const emit = chans => {
    let out = chans;
    if (cleaners) {
      out = chans.map((c, i) => cleaners[i].push(c));
      if (!out[0].length) return;
    }
    if (leveler) leveler.process(out);
    mixer.write(out);
    onProgress && onProgress(mixer.pos / SR, total);
  };
  const waitSink = async () => { while (sink.busy && sink.busy()) { if (signal && signal.aborted) throw abortErr(); await sleep(2); } };

  try {
    const readers = new Map();
    for (const seg of segments) {
        if (signal && signal.aborted) throw abortErr();
        const a = seg.probe && seg.probe.audio;
        if (!a) {
          // this video has no sound: silence for its length (inserted voices/music still play over it)
          let left = Math.round((seg.e - seg.s) / (seg.speed || 1) * SR);
          while (left > 0) {
            if (signal && signal.aborted) throw abortErr();
            const n = Math.min(SR, left);
            emit(Array.from({ length: nch }, () => new Float32Array(n)));
            left -= n;
            await waitSink();
          }
          continue;
        }
        if (!readers.has(seg.probe.file)) readers.set(seg.probe.file, makeReader(seg.probe.file));
        const read = readers.get(seg.probe.file), at = a.timescale;
        let failure = null;
        const resamplers = Array.from({ length: nch }, () => new Resampler(a.sampleRate, SR));
        const stretch = seg.speed && seg.speed !== 1 ? new TimeStretch(nch, seg.speed) : null;
        const decoder = new AudioDecoder({
          output: ad => {
            try {
              const sr = ad.sampleRate, n = ad.numberOfFrames, ch = ad.numberOfChannels, t0 = ad.timestamp / 1e6;
              const i0 = Math.max(0, Math.round((seg.s - t0) * sr)), i1 = Math.min(n, Math.round((seg.e - t0) * sr));
              if (i1 > i0) {
                const chans = [];
                for (let c = 0; c < nch; c++) {
                  const arr = new Float32Array(n);
                  ad.copyTo(arr, { planeIndex: Math.min(c, ch - 1), format: 'f32-planar' });
                  chans.push(resamplers[c].push(arr.subarray(i0, i1)));
                }
                if (chans[0].length) { const o = stretch ? stretch.push(chans) : chans; if (o[0].length) emit(o); }
              }
            } catch (e) { failure = failure || e; } finally { ad.close(); }
          },
          error: e => { failure = failure || e; },
        });
        decoder.configure({ codec: a.codec, sampleRate: a.sampleRate, numberOfChannels: a.channels, description: a.asc || undefined });
        const S = a.samples;
        let i0 = 0;
        while (i0 < S.length && (S[i0].cts + S[i0].duration) / at - a.offset <= seg.s) i0++;
        i0 = Math.max(0, i0 - 2); // warm-up frames
        for (let k = i0; k < S.length && S[k].cts / at - a.offset < seg.e; k++) {
          if (signal && signal.aborted) throw abortErr();
          if (failure) throw failure;
          while (decoder.decodeQueueSize > 12) await sleep(1);
          await waitSink();
          const data = await read(S[k].offset, S[k].size);
          decoder.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round((S[k].cts / at - a.offset) * 1e6),
            duration: Math.round(S[k].duration / at * 1e6),
            data: data.slice(),
          }));
          if (k % 64 === 0) await sleep(0);
        }
        await decoder.flush();
        decoder.close();
        if (failure) throw failure;
        if (stretch) { const tail = stretch.flush(); if (tail[0].length) emit(tail); }
    }
    if (cleaners) {
      const tails = cleaners.map(c => c.flush());
      if (tails[0].length) { if (leveler) leveler.process(tails); mixer.write(tails); }
    }
    mixer.finish();
    await sink.end();
  } finally {
    if (cleaners) cleaners.forEach(c => c.destroy());
  }
}

// ---------------------------------------------------------------- encoders / sinks

export async function pickAudioCodec(nch, allowOpus = true) {
  if (!window.AudioEncoder) return null;
  const tries = [{ name: 'aac', cfg: { codec: 'mp4a.40.2', sampleRate: SR, numberOfChannels: nch, bitrate: nch === 1 ? 96000 : 160000 } }];
  if (allowOpus) tries.push({ name: 'opus', cfg: { codec: 'opus', sampleRate: SR, numberOfChannels: nch, bitrate: nch === 1 ? 64000 : 112000 } });
  for (const t of tries) {
    const s = await AudioEncoder.isConfigSupported(t.cfg).catch(() => ({ supported: false }));
    if (s.supported) return t;
  }
  return null;
}

class Fifo {
  constructor() { this.parts = []; this.len = 0; }
  push(x) { if (x.length) { this.parts.push(x); this.len += x.length; } }
  pull(k) {
    const out = new Float32Array(k);
    let o = 0;
    while (o < k) {
      const p = this.parts[0], need = k - o;
      if (p.length <= need) { out.set(p, o); o += p.length; this.parts.shift(); }
      else { out.set(p.subarray(0, need), o); this.parts[0] = p.subarray(need); o = k; }
    }
    this.len -= k;
    return out;
  }
}

function encoderSink(encoder, nch) {
  const fifos = Array.from({ length: nch }, () => new Fifo());
  let pos = 0;
  const CH = 4800;
  const emit = n => {
    const data = new Float32Array(n * nch);
    for (let c = 0; c < nch; c++) data.set(fifos[c].pull(n), c * n);
    const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: n, numberOfChannels: nch, timestamp: Math.round(pos * 1e6 / SR), data });
    encoder.encode(ad);
    ad.close();
    pos += n;
  };
  return {
    write(chans) { chans.forEach((c, i) => fifos[i].push(c)); while (fifos[0].len >= CH) emit(CH); },
    async end() { if (fifos[0].len > 0) emit(fifos[0].len); },
    busy: () => encoder.encodeQueueSize > 24,
  };
}

// Encode the processed sound into an existing muxer (used by the video export).
export async function encodeAudioTrack({ muxer, pick, nch, pipeline, signal }) {
  let failure = null;
  const enc = new AudioEncoder({
    output: (c, m) => { try { muxer.addAudioChunk(c, m); } catch (e) { failure = failure || e; } },
    error: e => { failure = failure || e; },
  });
  enc.configure(pick.cfg);
  try {
    await runAudioPipeline({ ...pipeline, nch, sink: encoderSink(enc, nch), signal });
    await enc.flush();
    if (failure) throw failure;
  } finally { try { enc.close(); } catch (e) { /* ignore */ } }
}

function wavHeader(totalSamples, nch) {
  const bytes = totalSamples * nch * 2;
  const b = new DataView(new ArrayBuffer(44));
  const s = (o, t) => { for (let i = 0; i < t.length; i++) b.setUint8(o + i, t.charCodeAt(i)); };
  s(0, 'RIFF'); b.setUint32(4, 36 + bytes, true); s(8, 'WAVE'); s(12, 'fmt ');
  b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, nch, true);
  b.setUint32(24, SR, true); b.setUint32(28, SR * nch * 2, true); b.setUint16(32, nch * 2, true); b.setUint16(34, 16, true);
  s(36, 'data'); b.setUint32(40, bytes, true);
  return new Uint8Array(b.buffer);
}

function wavSink(writeFn, nch) {
  return {
    write(chans) {
      const n = chans[0].length, out = new Int16Array(n * nch);
      for (let i = 0; i < n; i++) for (let c = 0; c < nch; c++) {
        const v = Math.max(-1, Math.min(1, chans[c][i]));
        out[i * nch + c] = v < 0 ? v * 32768 : v * 32767;
      }
      this.pending = writeFn(new Uint8Array(out.buffer));
    },
    async end() { if (this.pending) await this.pending; },
    busy: () => false,
  };
}

// Collects the result as a playable AudioBuffer (used for the "listen to cleaned sound" test).
export async function renderToBuffer(args) {
  const chunks = [];
  const nch = args.nch;
  const sink = { write(c) { chunks.push(c); }, async end() {}, busy: () => false };
  await runAudioPipeline({ ...args, sink });
  const len = chunks.reduce((s, c) => s + c[0].length, 0);
  return { chunks, len, nch };
}

// ---------------------------------------------------------------- audio-only export (M4A / WAV)

export function audioChannels(segments, overlaysHaveStereo) {
  const chs = (segments || []).map(x => x.probe && x.probe.audio && x.probe.audio.channels).filter(Boolean);
  if (chs.length) return Math.max(1, Math.min(2, Math.max(...chs)));
  return overlaysHaveStereo ? 2 : 1;
}

export async function exportAudioOnly({ probe, segments, total, plan, format, target, fileHandle, onProgress, signal }) {
  const t0 = performance.now();
  let writable = null;
  const toFile = target === 'file';
  if (toFile) writable = await fileHandle.createWritable();
  const memParts = [];
  const nch = plan.nch;
  let kind = format, note = '';
  try {
    if (format === 'm4a') {
      const copyOk = plan.mode === 'copy' && segments.every(x => x.probe && x.probe.audio && x.probe.audio.isAAC);
      let pick = null;
      if (!copyOk) { pick = await pickAudioCodec(nch, false); if (!pick) { kind = 'wav'; note = 'This browser cannot create AAC sound here, so a WAV file was saved instead.'; } }
      if (kind === 'm4a') {
        const aud = copyOk ? segments[0].probe.audio : null;
        const tgt = toFile ? new FileSystemWritableFileStreamTarget(writable, { chunkSize: 4 * 1024 * 1024 }) : new ArrayBufferTarget();
        const muxer = new Muxer({
          target: tgt,
          audio: { codec: 'aac', numberOfChannels: copyOk ? aud.channels : nch, sampleRate: copyOk ? aud.sampleRate : SR },
          fastStart: toFile ? false : 'in-memory',
          firstTimestampBehavior: 'offset',
        });
        if (copyOk) {
          const readers = new Map();
          let meta = { decoderConfig: { codec: aud.codec, numberOfChannels: aud.channels, sampleRate: aud.sampleRate, description: aud.asc } };
          let outOff = 0;
          for (const seg of segments) {
            const a2 = seg.probe.audio, at = a2.timescale;
            if (!readers.has(seg.probe.file)) readers.set(seg.probe.file, makeReader(seg.probe.file));
            const read = readers.get(seg.probe.file);
            const S = a2.samples;
            let k = 0;
            while (k < S.length && (S[k].cts + S[k].duration) / at - a2.offset <= seg.s) k++;
            for (; k < S.length && S[k].cts / at - a2.offset < seg.e; k++) {
              if (signal && signal.aborted) throw abortErr();
              const d = await read(S[k].offset, S[k].size);
              const outSec = Math.max(outOff, S[k].cts / at - a2.offset - seg.s + outOff);
              muxer.addAudioChunkRaw(new Uint8Array(d), 'key', Math.round(outSec * 1e6), Math.round(S[k].duration / at * 1e6), meta);
              meta = undefined;
              if (k % 200 === 0) { onProgress && onProgress(outSec, total); await sleep(0); }
            }
            outOff += seg.e - seg.s;
          }
        } else {
          await encodeAudioTrack({ muxer, pick, nch, signal, pipeline: { probe, segments, total, settings: plan.settings, overlays: plan.overlays, onProgress } });
        }
        muxer.finalize();
        if (toFile) await writable.close(); else memParts.push(tgt.buffer);
      }
    }
    if (kind === 'wav') {
      const totalSamples = Math.round(total * SR);
      const hdr = wavHeader(totalSamples, nch);
      const w = toFile ? d => writable.write(d) : d => { memParts.push(d.slice().buffer); };
      await w(hdr);
      await runAudioPipeline({ probe, segments, total, settings: plan.settings, overlays: plan.overlays, nch, sink: wavSink(w, nch), onProgress, signal });
      if (toFile) await writable.close();
    }
  } catch (e) {
    if (writable) { try { await writable.abort(); } catch (_) { /* ignore */ } }
    throw e;
  }
  const seconds = (performance.now() - t0) / 1000;
  const res = { seconds, kind, note, speed: total / Math.max(0.001, seconds) };
  if (!toFile) res.blob = new Blob(memParts, { type: kind === 'wav' ? 'audio/wav' : 'audio/mp4' });
  return res;
}
