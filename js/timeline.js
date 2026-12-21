// Helpers for "which parts of the video are kept" (trim + removed sections).
// All times are in seconds on the ORIGINAL video's timeline.

export function normalizeCuts(cuts, lo, hi) {
  const arr = cuts
    .map(c => ({ s: Math.max(lo, Math.min(c.s, c.e)), e: Math.min(hi, Math.max(c.s, c.e)) }))
    .filter(c => c.e - c.s > 0.01)
    .sort((a, b) => a.s - b.s);
  const out = [];
  for (const c of arr) {
    const last = out[out.length - 1];
    if (last && c.s <= last.e) last.e = Math.max(last.e, c.e);
    else out.push({ ...c });
  }
  return out;
}

// Returns the list of kept segments [{s,e}] in order.
export function keepSegments(trimIn, trimOut, cuts) {
  let segs = [{ s: trimIn, e: trimOut }];
  for (const c of normalizeCuts(cuts, trimIn, trimOut)) {
    const next = [];
    for (const sg of segs) {
      if (c.e <= sg.s || c.s >= sg.e) { next.push(sg); continue; }
      if (c.s > sg.s) next.push({ s: sg.s, e: c.s });
      if (c.e < sg.e) next.push({ s: c.e, e: sg.e });
    }
    segs = next;
  }
  return segs.filter(x => x.e - x.s > 0.02);
}

export const keptDuration = segs => segs.reduce((a, x) => a + (x.e - x.s), 0);

// Position on the edited (output) timeline -> time in the original video.
export function outToSrc(segs, o, asEnd = false) {
  let acc = 0;
  for (const sg of segs) {
    const d = sg.e - sg.s;
    if (o < acc + d || (asEnd && o <= acc + d + 1e-9)) return sg.s + Math.max(0, o - acc);
    acc += d;
  }
  return segs.length ? segs[segs.length - 1].e : 0;
}

// Original time -> edited timeline position (null if that moment is cut out).
export function srcToOut(segs, t) {
  let acc = 0;
  for (const sg of segs) {
    if (t >= sg.s && t <= sg.e) return acc + (t - sg.s);
    acc += sg.e - sg.s;
  }
  return null;
}

// If t falls inside a removed part, returns the start of the next kept part (or null if none).
export function nextKeepStart(segs, t) {
  for (const sg of segs) {
    if (t >= sg.s && t < sg.e) return t;
    if (t < sg.s) return sg.s;
  }
  return null;
}
