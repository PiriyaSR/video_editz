// Reads MKV / WebM files: finds the video and sound tracks and every frame's position, so the same export
// code that works for MP4 can decode them. Only the small headers are read; frames are read later when needed.
import { makeReader } from './audio.js';

const hex2 = n => n.toString(16).padStart(2, '0');

function vintLen(b) { let n = 1; for (let m = 0x80; m && !(b & m); m >>= 1) n++; return n; }

const ID = {
  EBML: 0x1A45DFA3, Segment: 0x18538067, Info: 0x1549A966, TimestampScale: 0x2AD7B1, Duration: 0x4489,
  Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackType: 0x83, CodecID: 0x86, CodecPrivate: 0x63A2,
  DefaultDuration: 0x23E383, Video: 0xE0, PixelWidth: 0xB0, PixelHeight: 0xBA, Audio: 0xE1, SamplingFrequency: 0xB5, Channels: 0x9F,
  Cluster: 0x1F43B675, Timecode: 0xE7, SimpleBlock: 0xA3, BlockGroup: 0xA0, Block: 0xA1, BlockDuration: 0x9B, ReferenceBlock: 0xFB,
  Cues: 0x1C53BB6B, SeekHead: 0x114D9B74, Tags: 0x1254C367, Chapters: 0x1043A770, Attachments: 0x1941A469,
};
const TOP_LEVEL = new Set([ID.Cluster, ID.Cues, ID.Tags, ID.Chapters, ID.Attachments, ID.SeekHead, ID.Info, ID.Tracks]);

export function isMatroska(head) { return head.length >= 4 && head[0] === 0x1A && head[1] === 0x45 && head[2] === 0xDF && head[3] === 0xA3; }

function avcCodec(d) { return d && d.length >= 4 ? `avc1.${hex2(d[1])}${hex2(d[2])}${hex2(d[3])}` : 'avc1.640028'; }
function hevcCodec(d) {
  if (!d || d.length < 13) return 'hvc1.1.6.L93.B0';
  const space = ['', 'A', 'B', 'C'][d[1] >> 6], tier = (d[1] >> 5) & 1 ? 'H' : 'L', prof = d[1] & 31;
  let compat = ((d[2] << 24) | (d[3] << 16) | (d[4] << 8) | d[5]) >>> 0, rev = 0;
  for (let i = 0; i < 32; i++) { rev = ((rev << 1) | (compat & 1)) >>> 0; compat >>>= 1; }
  const cons = [...d.slice(6, 12)];
  while (cons.length > 1 && cons[cons.length - 1] === 0) cons.pop();
  return `hvc1.${space}${prof}.${rev.toString(16)}.${tier}${d[12]}.${cons.map(x => x.toString(16)).join('.')}`;
}

export async function probeMKV(file) {
  const read = makeReader(file);
  const size = file.size;
  const uint = b => { let v = 0; for (const x of b) v = v * 256 + x; return v; };
  const flt = b => { const dv = new DataView(b.buffer, b.byteOffset, b.byteLength); return b.length === 4 ? dv.getFloat32(0) : b.length === 8 ? dv.getFloat64(0) : 0; };

  async function head(pos) {
    if (pos + 2 > size) return null;
    const b = await read(pos, Math.min(12, size - pos));
    const il = vintLen(b[0]);
    if (il > 4) throw new Error('This file is damaged (bad element id).');
    let id = 0; for (let i = 0; i < il; i++) id = id * 256 + b[i];
    const sl = vintLen(b[il]);
    if (sl > 8 || il + sl > b.length) throw new Error('This file is damaged (bad element size).');
    let v = b[il] & (0xFF >> sl), allOnes = v === (0xFF >> sl);
    for (let i = 1; i < sl; i++) { v = v * 256 + b[il + i]; if (b[il + i] !== 0xFF) allOnes = false; }
    return { id, hdr: il + sl, size: allOnes ? -1 : v, pos };
  }

  let scale = 1e6, durationTicks = 0;
  const tracks = [];
  const samples = new Map(); // track number -> [{cts,...}]
  let clusterTime = 0;

  async function readTrackEntry(pos, end) {
    const t = { number: 0, type: 0, codecId: '', priv: null, defDur: 0, w: 0, h: 0, rate: 0, ch: 0 };
    while (pos < end) {
      const h = await head(pos); if (!h) break;
      const dp = pos + h.hdr, de = dp + h.size;
      if (h.id === ID.Video || h.id === ID.Audio) {
        let p = dp;
        while (p < de) {
          const c = await head(p); if (!c) break;
          const v = await read(p + c.hdr, Math.min(c.size, 8));
          if (c.id === ID.PixelWidth) t.w = uint(v); else if (c.id === ID.PixelHeight) t.h = uint(v);
          else if (c.id === ID.SamplingFrequency) t.rate = flt(v); else if (c.id === ID.Channels) t.ch = uint(v);
          p += c.hdr + c.size;
        }
      } else if (h.size >= 0) {
        const v = await read(dp, h.id === ID.CodecPrivate ? h.size : Math.min(h.size, 64));
        if (h.id === ID.TrackNumber) t.number = uint(v); else if (h.id === ID.TrackType) t.type = uint(v);
        else if (h.id === ID.CodecID) t.codecId = new TextDecoder().decode(v);
        else if (h.id === ID.CodecPrivate) t.priv = v.slice();
        else if (h.id === ID.DefaultDuration) t.defDur = uint(v);
      }
      pos = de;
    }
    return t;
  }

  async function addBlock(pos, payload, extra) {
    const b = await read(pos, 4);
    const tl = vintLen(b[0]);
    let num = b[0] & (0xFF >> tl);
    for (let i = 1; i < tl; i++) num = num * 256 + b[i];
    const f = await read(pos + tl, 3);
    let rel = (f[0] << 8) | f[1]; if (rel & 0x8000) rel -= 0x10000;
    const flags = f[2];
    const list = samples.get(num) || (samples.set(num, []), samples.get(num));
    list.push({
      cts: clusterTime + rel, dts: clusterTime + rel, duration: extra.dur || 0,
      is_sync: extra.key !== undefined ? extra.key : !!(flags & 0x80),
      offset: pos + tl + 3, size: payload - tl - 3, lace: (flags & 0x06) !== 0,
    });
  }

  async function walkCluster(pos, end) {
    while (pos < end) {
      const h = await head(pos); if (!h) return size;
      if (end === size && TOP_LEVEL.has(h.id) && h.id !== ID.Cluster) return pos; // unknown-size cluster ended
      if (h.id === ID.Cluster && h.size < 0) return pos;
      if (h.id === ID.Cluster) return pos;
      if (h.size < 0) return pos;
      const dp = pos + h.hdr;
      if (h.id === ID.Timecode) clusterTime = uint(await read(dp, h.size));
      else if (h.id === ID.SimpleBlock) await addBlock(dp, h.size, {});
      else if (h.id === ID.BlockGroup) {
        let p = dp, blk = null, dur = 0, key = true;
        while (p < dp + h.size) {
          const c = await head(p); if (!c) break;
          if (c.id === ID.Block) blk = { pos: p + c.hdr, size: c.size };
          else if (c.id === ID.BlockDuration) dur = uint(await read(p + c.hdr, c.size));
          else if (c.id === ID.ReferenceBlock) key = false;
          p += c.hdr + c.size;
        }
        if (blk) await addBlock(blk.pos, blk.size, { dur, key });
      }
      pos = dp + h.size;
    }
    return pos;
  }

  // ---- walk the file ----
  let pos = 0;
  const first = await head(0);
  if (!first || first.id !== ID.EBML) return { ok: false, reason: 'This does not look like an MKV/WebM file.' };
  pos = first.hdr + first.size;
  const seg = await head(pos);
  if (!seg || seg.id !== ID.Segment) return { ok: false, reason: 'No data found in this MKV/WebM file.' };
  pos += seg.hdr;
  const segEnd = seg.size < 0 ? size : Math.min(size, pos + seg.size);
  while (pos < segEnd) {
    const h = await head(pos);
    if (!h) break;
    const dp = pos + h.hdr;
    if (h.id === ID.Info && h.size >= 0) {
      let p = dp;
      while (p < dp + h.size) {
        const c = await head(p); if (!c) break;
        if (c.id === ID.TimestampScale) scale = uint(await read(p + c.hdr, c.size));
        else if (c.id === ID.Duration) durationTicks = flt(await read(p + c.hdr, c.size));
        p += c.hdr + c.size;
      }
      pos = dp + h.size;
    } else if (h.id === ID.Tracks && h.size >= 0) {
      let p = dp;
      while (p < dp + h.size) {
        const c = await head(p); if (!c) break;
        if (c.id === ID.TrackEntry) tracks.push(await readTrackEntry(p + c.hdr, p + c.hdr + c.size));
        p += c.hdr + c.size;
      }
      pos = dp + h.size;
    } else if (h.id === ID.Cluster) {
      pos = await walkCluster(dp, h.size < 0 ? size : dp + h.size);
    } else if (h.size < 0) { break; } else pos = dp + h.size;
  }

  const timescale = 1e9 / scale;
  const vT = tracks.find(t => t.type === 1), aT = tracks.find(t => t.type === 2);
  if (!vT) return { ok: false, reason: 'No video track found.' };
  const vS = samples.get(vT.number) || [];
  if (!vS.length) return { ok: false, reason: 'No video frames found.' };

  let codec, description;
  const cid = vT.codecId;
  if (cid === 'V_MPEG4/ISO/AVC') { codec = avcCodec(vT.priv); description = vT.priv; }
  else if (cid === 'V_MPEGH/ISO/HEVC') { codec = hevcCodec(vT.priv); description = vT.priv; }
  else if (cid === 'V_VP9') codec = 'vp09.00.10.08';
  else if (cid === 'V_VP8') codec = 'vp8';
  else if (cid === 'V_AV1') { codec = 'av01.0.04M.08'; description = vT.priv && vT.priv.length > 4 ? vT.priv.slice(4) : undefined; }
  else return { ok: false, reason: `The video format ${cid} cannot be exported (supported: H.264, HEVC, VP8, VP9, AV1).` };

  // frame lengths; decode times that never run backwards (needed when frames are reordered)
  const defTicks = vT.defDur ? vT.defDur / scale : 0;
  const order = vS.map(s => s.cts).sort((a, b) => a - b);
  let lag = 0;
  vS.forEach((s, i) => { lag = Math.max(lag, order[i] - s.cts); });
  vS.forEach((s, i) => {
    s.dts = order[i] - lag;
    if (!s.duration) s.duration = defTicks || (order[Math.min(i + 1, order.length - 1)] - order[i]) || timescale / 30;
  });
  const lastEnd = Math.max(...vS.slice(-8).map(s => s.cts + s.duration));
  const duration = durationTicks ? durationTicks / timescale : lastEnd / timescale;
  const video = {
    id: vT.number, codec, timescale, offset: 0, samples: vS, description,
    codedW: vT.w, codedH: vT.h, rotation: 0, dispW: vT.w, dispH: vT.h, duration: Math.max(duration, lastEnd / timescale),
  };

  const notes = [];
  let audio = null;
  if (aT) {
    const aS = (samples.get(aT.number) || []);
    const id = aT.codecId;
    let acodec = null, asc = aT.priv || null;
    if (/^A_AAC/.test(id)) acodec = `mp4a.40.${asc && asc.length ? (asc[0] >> 3) : 2}`;
    else if (id === 'A_OPUS') acodec = 'opus';
    else if (id === 'A_FLAC') acodec = 'flac';
    else if (id === 'A_MPEG/L3') { acodec = 'mp3'; asc = null; }
    else if (id === 'A_VORBIS') acodec = 'vorbis';
    if (!acodec || !aS.length) notes.push(`The sound format ${id} is not supported, so the export would have no sound.`);
    else if (aS.some(s => s.lace)) notes.push('The sound in this file uses a packing (lacing) that is not supported, so the export would have no sound.');
    else {
      const aDef = aT.defDur ? aT.defDur / scale : 0;
      aS.forEach((s, i) => { if (!s.duration) s.duration = aDef || ((aS[i + 1] ? aS[i + 1].cts - s.cts : s.duration) || 0); s.is_sync = true; });
      audio = {
        id: aT.number, codec: acodec, timescale, offset: 0, samples: aS, channels: aT.ch || 2,
        sampleRate: Math.round(aT.rate) || 48000, asc, isAAC: /^mp4a\.40\./.test(acodec) && !!asc,
      };
    }
  }
  const fps = vS.length / Math.max(0.001, video.duration);
  if (audio && !audio.isAAC) notes.push('The sound will be converted when exporting.');
  return { ok: true, video, audio, fps, notes: notes.filter(n => !/converted/.test(n)), file };
}
