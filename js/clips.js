// The timeline: an ordered list of clips. Each clip is a piece of one source video:
//   { id, grp, src, in, out }   (in/out are seconds inside that source video)
// All functions here are pure: they take a clips list and return a new one.
export const uid = () => Math.random().toString(36).slice(2, 9);
const EPS = 0.04; // pieces shorter than this are not created

// speed: 1 = normal, 2 = twice as fast. A clip's length on the timeline is its source length / speed.
export const spd = c => (c.speed > 0 ? c.speed : 1);
export const dur = c => (c.out - c.in) / spd(c);
export const segDur = s => (s.e - s.s) / (s.speed > 0 ? s.speed : 1);
export const total = clips => clips.reduce((s, c) => s + dur(c), 0);

export function layout(clips) {
  let a = 0;
  return clips.map(c => { const o = { ...c, start: a, length: dur(c) }; a += o.length; return o; });
}

// Which clip is at timeline time T? -> { i, local (seconds inside the clip), start }
export function locate(clips, T) {
  let a = 0;
  for (let i = 0; i < clips.length; i++) {
    const d = dur(clips[i]);
    if (T < a + d || i === clips.length - 1) return { i, local: Math.min(Math.max(T - a, 0), d), start: a };
    a += d;
  }
  return null;
}

// Cut the clip at T into two. at = index of the clip that now starts at T (may equal clips.length).
export function splitAt(clips, T) {
  const loc = locate(clips, T);
  if (!loc) return { clips, at: 0 };
  const c = clips[loc.i], d = dur(c);
  if (loc.local <= EPS) return { clips, at: loc.i };
  if (loc.local >= d - EPS) return { clips, at: loc.i + 1 };
  const cut = c.in + loc.local * spd(c);
  const out = [...clips];
  const { tin, ...rest } = c; // a transition belongs to the start of the first half only
  out.splice(loc.i, 1, { ...c, out: cut }, { ...rest, id: uid(), in: cut });
  return { clips: out, at: loc.i + 1 };
}

// Remove everything between two timeline times; what follows moves up to close the gap.
export function removeRange(clips, t1, t2) {
  const lo = Math.min(t1, t2), hi = Math.max(t1, t2);
  if (hi - lo < 0.05) return null;
  const r1 = splitAt(clips, lo);
  const r2 = splitAt(r1.clips, hi);
  const out = [...r2.clips.slice(0, r1.at), ...r2.clips.slice(r2.at)];
  return out.length ? out : null;
}

export function deleteClip(clips, i) {
  if (clips.length < 2 || i < 0 || i >= clips.length) return null;
  return clips.filter((_, k) => k !== i);
}

export function moveClip(clips, i, dir) {
  const j = i + dir;
  if (i < 0 || j < 0 || i >= clips.length || j >= clips.length) return null;
  const out = [...clips];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

// Remove the start of the clip at T (up to T) / the end of it (after T).
export function trimStartAt(clips, T) {
  const loc = locate(clips, T);
  if (!loc || loc.local < EPS || dur(clips[loc.i]) - loc.local < EPS) return null;
  const out = [...clips];
  out[loc.i] = { ...clips[loc.i], in: clips[loc.i].in + loc.local * spd(clips[loc.i]) };
  return { clips: out, i: loc.i };
}
export function trimEndAt(clips, T) {
  const loc = locate(clips, T);
  if (!loc || loc.local < EPS || dur(clips[loc.i]) - loc.local < EPS) return null;
  const out = [...clips];
  out[loc.i] = { ...clips[loc.i], out: clips[loc.i].in + loc.local * spd(clips[loc.i]) };
  return { clips: out, i: loc.i };
}

// Put a new clip in at timeline time T (splitting the clip there if T is in the middle of one).
export function insertAt(clips, T, clip) {
  const r = splitAt(clips, T);
  const out = [...r.clips];
  out.splice(r.at, 0, clip);
  return { clips: out, at: r.at };
}

// Where does a moment of the OLD timeline land on the NEW timeline? (null if it was removed)
export function remapTime(oldClips, newClips, t) {
  const loc = locate(oldClips, t);
  if (!loc) return null;
  const c = oldClips[loc.i];
  const srcT = c.in + loc.local * spd(c);
  let a = 0;
  for (const n of newClips) {
    if (n.grp === c.grp && srcT >= n.in - 1e-6 && srcT < n.out - 1e-6) return a + (srcT - n.in) / spd(n);
    a += dur(n);
  }
  return null;
}

// Re-place timed items (captions, added voices) after an edit so they stay with their clip.
// Items whose clip was removed are dropped. Returns { items, dropped }.
export function remapItems(oldClips, newClips, items, getStart, getLen, setTimes) {
  const out = [];
  let dropped = 0;
  const T = total(newClips);
  for (const it of items) {
    const s = remapTime(oldClips, newClips, getStart(it));
    if (s === null || s >= T - 0.01) { dropped++; continue; }
    const copy = { ...it };
    setTimes(copy, s, getLen(it));
    out.push(copy);
  }
  out.sort((a, b) => getStart(a) - getStart(b));
  return { items: out, dropped };
}

// Pieces of source video for a stretch of timeline time: [{ src, s, e, ...extra }]
export function segmentsBetween(clips, t0, t1, extra) {
  const out = [];
  let a = 0;
  for (const c of clips) {
    const d = dur(c), s = Math.max(t0, a), e = Math.min(t1, a + d);
    const sp = spd(c);
    if (e - s > 0.001) out.push({ src: c.src, s: c.in + (s - a) * sp, e: c.in + (e - a) * sp, ...(sp !== 1 ? { speed: sp } : {}), ...(extra ? extra(c) : {}) });
    a += d;
  }
  return out;
}

// Put several clips in a row at timeline time T (splitting the clip there if needed).
export function insertMany(clips, T, list) {
  const r = splitAt(clips, T);
  const out = [...r.clips];
  out.splice(r.at, 0, ...list);
  return { clips: out, at: r.at };
}
