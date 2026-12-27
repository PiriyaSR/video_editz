// Things drawn on top of the main picture: a small inset video (picture-in-picture, which can swap
// places with the main video), and pictures / memes / GIFs. Times are in timeline seconds.
//   pip   = { id, type:'pip',   src, name, start, len, srcIn, x, y, w, shape, border, opacity, swaps:[{at,dur}] }
//   image = { id, type:'image', imgId, name, start, len, x, y, w, rot, opacity, anim }
// x, y = centre of the item (0..1 of the frame); w = width as a fraction of the frame width.
const uid = () => Math.random().toString(36).slice(2, 9);
export const SWAP_RAMP = 0.45; // seconds the swap animation takes

export const newPip = (src, name, start, len) => ({
  id: uid(), type: 'pip', src, name, start, len, srcIn: 0, x: 0.82, y: 0.78, w: 0.3,
  shape: 'round', border: true, opacity: 1, swaps: [],
});
export const newImageOv = (imgId, name, start, len) => ({
  id: uid(), type: 'image', imgId, name, start, len, x: 0.5, y: 0.5, w: 0.3, rot: 0, opacity: 1, anim: 'pop',
});

export const isActive = (o, t) => t >= o.start - 1e-6 && t < o.start + o.len;
export const ease = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };

// 0 = normal (main big, inset small), 1 = swapped. Smooth in between.
export function swapAmount(o, t) {
  let best = 0;
  for (const w of o.swaps || []) {
    const a = o.start + w.at, b = a + w.dur;
    best = Math.max(best, ease(Math.min((t - a) / SWAP_RAMP, (b - t) / SWAP_RAMP)));
  }
  return best;
}

// the picture to show for an image/GIF at time t (a GIF has many frames)
export function pickImage(images, o, t) {
  const e = images.get(o.imgId);
  if (!e) return null;
  if (!e.frames || !e.frames.length) return e;
  let k = (t - o.start) % e.total;
  if (k < 0) k += e.total;
  for (const f of e.frames) { if (k < f.dur) return { src: f.src, w: e.w, h: e.h }; k -= f.dur; }
  return e.frames[0] && { src: e.frames[0].src, w: e.w, h: e.h };
}

// The list renderFrame draws for one output frame.
//   getPip(o) -> { src, w, h, rot } or null (video not ready / missing)
export function frameOverlays(project, t, getPip, images) {
  const out = [];
  for (const o of project.overlays || []) {
    if (!isActive(o, t)) continue;
    if (o.type === 'pip') {
      const f = getPip(o);
      if (f) out.push({ kind: 'pip', o, src: f.src, sw: f.w, sh: f.h, rot: f.rot || 0, s: swapAmount(o, t) });
    } else if (o.type !== 'image') {
      out.push({ kind: 'mark', o, k: t - o.start });
    } else {
      const im = pickImage(images, o, t);
      if (im) out.push({ kind: 'img', o, im, k: t - o.start });
    }
  }
  return out;
}

// where an inset sits, in pixels
export function insetRect(o, W, H, sw, sh) {
  const w = o.w * W;
  const aspect = o.shape === 'circle' ? 1 : (sw && sh ? sw / sh : 16 / 9);
  const h = w / aspect;
  return { x: o.x * W - w / 2, y: o.y * H - h / 2, w, h };
}
