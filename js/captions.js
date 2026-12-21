// Caption helpers: pasted text -> timed captions, SRT in/out, time formatting.
import { keptDuration, outToSrc } from './timeline.js';

export function fmtTime(t, withMs = true) {
  if (!isFinite(t) || t < 0) t = 0;
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = withMs ? s.toFixed(2).padStart(5, '0') : String(Math.floor(s)).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${String(m).padStart(2, '0')}:${ss}`;
}

// Accepts 83.5, 1:23, 01:23.45, 1:02:03, 00:00:01,500
export function parseTime(str) {
  if (typeof str === 'number') return str;
  const s = String(str).trim().replace(',', '.');
  if (!s) return NaN;
  const parts = s.split(':');
  if (parts.length > 3 || parts.some(p => p === '' || isNaN(Number(p)))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + Number(p), 0);
}

function srtTime(t) {
  const ms = Math.round(Math.max(0, t) * 1000);
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000), r = ms % 1000;
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

export function toSRT(cues) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
}

export function looksLikeSRT(text) {
  return /\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}/.test(text);
}

export function parseSRT(text) {
  const blocks = text.replace(/\r/g, '').split(/\n\s*\n/);
  const cues = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter(l => l.trim() !== '');
    const idx = lines.findIndex(l => l.includes('-->'));
    if (idx < 0) continue;
    const [a, z] = lines[idx].split('-->').map(x => parseTime(x.trim().split(' ')[0]));
    if (isNaN(a) || isNaN(z)) continue;
    const t = lines.slice(idx + 1).join('\n').trim();
    if (t) cues.push({ start: a, end: z, text: t });
  }
  return cues;
}

// Break a long line into pieces of at most maxChars, only at spaces.
export function splitLong(line, maxChars) {
  line = line.trim();
  if (!maxChars || line.length <= maxChars) return [line];
  const words = line.split(/\s+/);
  const out = [];
  let cur = '';
  for (const w of words) {
    if (cur && (cur + ' ' + w).length > maxChars) { out.push(cur); cur = w; }
    else cur = cur ? cur + ' ' + w : w;
  }
  if (cur) out.push(cur);
  // avoid a tiny orphan last piece
  if (out.length > 1 && out[out.length - 1].length < maxChars * 0.3) {
    const last = out.pop();
    out[out.length - 1] += ' ' + last;
  }
  return out;
}

const TS_LINE = /^\s*\[?((?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)\]?\s*[-–]?\s+(.+)$/;

// Turn pasted text into timed cues.
//  - SRT text is imported as-is.
//  - Lines that begin with a time (e.g. "01:23 hello") use those times.
//  - Otherwise lines are spread across the kept video, in proportion to their length.
export function cuesFromText(text, segs, opts = {}) {
  const maxChars = opts.maxChars ?? 42;
  text = text.replace(/\r/g, '');
  if (looksLikeSRT(text)) return { cues: parseSRT(text), mode: 'srt' };

  const rawLines = text.split('\n').map(l => l.trim()).filter(Boolean);
  if (!rawLines.length) return { cues: [], mode: 'empty' };

  const stamped = rawLines.map(l => l.match(TS_LINE));
  if (stamped.filter(Boolean).length >= Math.max(2, rawLines.length * 0.6)) {
    const items = [];
    stamped.forEach((m, i) => {
      if (m) items.push({ start: parseTime(m[1]), text: m[2].trim() });
      else if (items.length) items[items.length - 1].text += ' ' + rawLines[i];
    });
    const cues = items.map((it, i) => ({
      start: it.start,
      end: i + 1 < items.length ? items[i + 1].start : it.start + 4,
      text: it.text,
    }));
    return { cues, mode: 'timestamps' };
  }

  const lines = rawLines.flatMap(l => splitLong(l, maxChars));
  const total = keptDuration(segs);
  if (!total) return { cues: [], mode: 'empty' };
  const weights = lines.map(l => Math.max(l.length, 8));
  const wsum = weights.reduce((a, b) => a + b, 0);
  const cues = [];
  let acc = 0;
  lines.forEach((l, i) => {
    const d = total * weights[i] / wsum;
    cues.push({
      start: outToSrc(segs, acc),
      end: outToSrc(segs, acc + d, true),
      text: l,
    });
    acc += d;
  });
  return { cues, mode: 'auto' };
}

export function activeCue(cues, t) {
  // cues are usually sorted; small lists, linear scan is fine
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (t >= c.start && t < c.end) return c;
  }
  return null;
}
