// Transitions between clips and the "look" (colour effects) of a clip.
// A transition belongs to the clip it leads into: clip.tin = { type, dur }.  The end of the video can fade out
// with project.endFade = { type, dur }.  Looks: clip.fx = { preset, bright, contrast, sat, gray, sepia, blur, hue }.
// Fades/slides/zoom/blur use the last half of the clip before and the first half of the clip after the cut (no
// overlap, so sound and timing never change). "dissolve" is a real crossfade into a title card / slide.
const ease = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };

export const TRANSITIONS = {
  none: 'No transition', fade: 'Fade through black', white: 'Flash through white', zoom: 'Zoom out and in',
  slide: 'Slide', blur: 'Blur', dissolve: 'Crossfade (into a title card or slide)',
};
export const PRESETS = {
  none: { label: 'None' },
  bw: { label: 'Black & white', gray: 100, contrast: 110 },
  warm: { label: 'Warm', sepia: 25, sat: 115, bright: 104 },
  cool: { label: 'Cool', hue: -12, sat: 108 },
  vivid: { label: 'Vivid', sat: 145, contrast: 110 },
  faded: { label: 'Faded', contrast: 85, sat: 80, bright: 110 },
  vintage: { label: 'Vintage', sepia: 55, contrast: 105, sat: 90, bright: 96 },
  bright: { label: 'Brighter', bright: 120, contrast: 105 },
  dark: { label: 'Darker', bright: 80 },
};
const L = c => (c.out - c.in) / (c.speed > 0 ? c.speed : 1);
export const isCard = c => c && c.kind === 'card';

export function fxString(fx) {
  if (!fx) return '';
  const p = [];
  if (fx.bright != null && fx.bright !== 100) p.push(`brightness(${fx.bright}%)`);
  if (fx.contrast != null && fx.contrast !== 100) p.push(`contrast(${fx.contrast}%)`);
  if (fx.sat != null && fx.sat !== 100) p.push(`saturate(${fx.sat}%)`);
  if (fx.gray) p.push(`grayscale(${fx.gray}%)`);
  if (fx.sepia) p.push(`sepia(${fx.sepia}%)`);
  if (fx.hue) p.push(`hue-rotate(${fx.hue}deg)`);
  if (fx.blur) p.push(`blur(${fx.blur}px)`);
  return p.join(' ');
}
export const fxEmpty = fx => !fxString(fx);

// the clip playing at timeline time t: { c, i, start, len }
export function clipAt(clips, t) {
  let a = 0;
  for (let i = 0; i < clips.length; i++) {
    const len = L(clips[i]);
    if (t < a + len || i === clips.length - 1) return { c: clips[i], i, start: a, len };
    a += len;
  }
  return null;
}
export const fxAt = (project, t) => { const h = clipAt(project.clips, t); return h && h.c.fx; };

// What is happening to the picture at time t: null, or
//  { type, a (0..1 how far), side:'out'|'in' }  or  { type:'dissolve', a, next: clip }
export function transitionAt(project, t) {
  const clips = project.clips;
  if (!clips.length) return null;
  const h = clipAt(clips, t);
  if (!h) return null;
  const total = clips.reduce((s, c) => s + L(c), 0);
  const ef = project.endFade;
  if (ef && ef.type && ef.type !== 'none' && t >= total - ef.dur && ef.dur > 0) {
    return { type: ef.type === 'dissolve' ? 'fade' : ef.type, a: ease((t - (total - ef.dur)) / ef.dur), side: 'out' };
  }
  const here = h.c.tin;
  // inside the first half of the clip after the cut (or the whole fade-in at the very start)
  if (here && here.type && here.type !== 'none') {
    if (h.i === 0) {
      if (t < here.dur) return { type: here.type === 'dissolve' ? 'fade' : here.type, a: 1 - ease(t / here.dur), side: 'in' };
    } else {
      const hh = Math.min(here.dur / 2, h.len / 2, L(clips[h.i - 1]) / 2);
      if (here.type !== 'dissolve' && t - h.start < hh) return { type: here.type, a: 1 - ease((t - h.start) / hh), side: 'in' };
    }
  }
  // the tail of this clip, when the next clip has a transition
  const nx = clips[h.i + 1];
  if (nx && nx.tin && nx.tin.type && nx.tin.type !== 'none') {
    if (nx.tin.type === 'dissolve' && isCard(nx)) {
      const d = Math.min(nx.tin.dur, h.len * 0.9);
      if (t >= h.start + h.len - d) return { type: 'dissolve', a: ease((t - (h.start + h.len - d)) / d), next: nx };
    } else {
      const hh = Math.min(nx.tin.dur / 2, h.len / 2, L(nx) / 2);
      const ty = nx.tin.type === 'dissolve' ? 'fade' : nx.tin.type;
      if (t >= h.start + h.len - hh) return { type: ty, a: ease((t - (h.start + h.len - hh)) / hh), side: 'out' };
    }
  }
  return null;
}

let tmp = null;
// Apply a transition on top of the finished picture (before watermark and captions).
export function applyTransition(ctx, W, H, tr) {
  if (!tr || tr.a <= 0.001) return;
  const a = Math.min(1, tr.a);
  if (tr.type === 'dissolve') {
    if (!tr.nextCv) return;
    ctx.save(); ctx.globalAlpha = a; ctx.drawImage(tr.nextCv, 0, 0, W, H); ctx.restore();
    return;
  }
  if (tr.type === 'fade' || tr.type === 'white') {
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = tr.type === 'white' ? '#fff' : '#000'; ctx.fillRect(0, 0, W, H); ctx.restore();
    return;
  }
  if (!tmp || tmp.width !== W || tmp.height !== H) tmp = new OffscreenCanvas(W, H);
  const tc = tmp.getContext('2d');
  tc.globalAlpha = 1; tc.clearRect(0, 0, W, H);
  tc.drawImage(ctx.canvas, 0, 0);
  ctx.save();
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  if (tr.type === 'slide') {
    ctx.drawImage(tmp, (tr.side === 'out' ? -1 : 1) * a * W, 0);
  } else if (tr.type === 'zoom') {
    const s = 1 + 0.5 * a;
    ctx.globalAlpha = 1 - a;
    ctx.translate(W / 2, H / 2); ctx.scale(s, s); ctx.translate(-W / 2, -H / 2);
    ctx.drawImage(tmp, 0, 0);
  } else if (tr.type === 'blur') {
    ctx.filter = `blur(${Math.round(a * 28 * W / 1920 + 0.5)}px)`;
    ctx.globalAlpha = 1 - 0.75 * a;
    ctx.drawImage(tmp, 0, 0);
  }
  ctx.restore();
}
