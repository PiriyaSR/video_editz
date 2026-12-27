// Highlight tools drawn on the video: arrows, free-hand highlighter, boxes/ovals (can blink), spotlight,
// click ripples, stickers, and "zoom to an area". They live in project.overlays next to pictures and
// inset videos, so they follow the clips, undo and export the same way. Positions are fractions (0..1) of the frame.
//   arrow  {x1,y1,x2,y2}            pen {pts:[[x,y]...]}          box/oval/spot {x,y,w,h} (top-left + size)
//   ripple {x,y}                    sticker {x,y,emoji,size}      zoom {x,y,scale}   (x,y = centre of the area)
// common: color, width (1..40, thousandths of the frame width), opacity, blink
export const MARK_TYPES = ['arrow', 'pen', 'box', 'oval', 'spot', 'ripple', 'sticker', 'zoom'];
export const isMark = o => MARK_TYPES.includes(o.type);
const uid = () => Math.random().toString(36).slice(2, 9);
const ease = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const ZOOM_RAMP = 0.5;

export const NAMES = { arrow: 'Arrow', pen: 'Highlighter', box: 'Box', oval: 'Oval', spot: 'Spotlight', ripple: 'Click', sticker: 'Sticker', zoom: 'Zoom' };

export function newMark(type, start, len, opt = {}) {
  const base = { id: uid(), type, name: NAMES[type], start, len, color: opt.color || '#ffd400', width: opt.width || 6, opacity: 1, blink: !!opt.blink };
  if (type === 'pen') { base.opacity = 0.45; base.width = opt.penWidth || 28; base.pts = []; }
  if (type === 'box' || type === 'oval') base.fill = false;
  if (type === 'spot') { base.dim = 0.65; base.shape = 'oval'; }
  if (type === 'sticker') { base.emoji = opt.emoji || '⭐'; base.size = 0.07; }
  if (type === 'zoom') base.scale = opt.scale || 2;
  if (type === 'ripple') base.width = 5;
  return base;
}

// where the zoom puts the picture: { tx, ty, s } or null
export function zoomTransform(project, t, W, H) {
  let best = null, ba = 0;
  for (const o of project.overlays || []) {
    if (o.type !== 'zoom' || t < o.start || t >= o.start + o.len) continue;
    const a = ease(Math.min((t - o.start) / ZOOM_RAMP, (o.start + o.len - t) / ZOOM_RAMP));
    if (a > ba) { ba = a; best = o; }
  }
  if (!best || ba < 0.001) return null;
  const s = 1 + (best.scale - 1) * ba;
  return { s, tx: clamp(W / 2 - s * best.x * W, W - s * W, 0), ty: clamp(H / 2 - s * best.y * H, H - s * H, 0) };
}

const bbox = (pts, pad) => {
  let a = 1, b = 1, c = 0, d = 0;
  for (const [x, y] of pts) { a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y); }
  return [a - pad, b - pad, c - a + 2 * pad, d - b + 2 * pad];
};
function markBox(o) { // frame fractions [x,y,w,h]
  switch (o.type) {
    case 'arrow': return bbox([[o.x1, o.y1], [o.x2, o.y2]], 0.02);
    case 'pen': return o.pts.length ? bbox(o.pts, 0.015) : [0, 0, 0, 0];
    case 'ripple': return [o.x - 0.05, o.y - 0.08, 0.1, 0.16];
    case 'sticker': return [o.x - o.size / 2, o.y - o.size * 0.9, o.size, o.size * 1.8];
    case 'zoom': return [o.x - 0.5 / o.scale, o.y - 0.5 / o.scale, 1 / o.scale, 1 / o.scale];
    default: return [o.x, o.y, o.w, o.h];
  }
}

// Draw one mark; k = seconds since it appeared. Returns nothing; sets it.rect (pixels) for selecting/dragging.
export function drawMark(ctx, W, H, it) {
  const o = it.o, k = it.k;
  const bx = markBox(o);
  it.rect = { x: bx[0] * W, y: bx[1] * H, w: bx[2] * W, h: bx[3] * H };
  if (o.type === 'zoom') return;
  const live = !!o.live;
  let alpha = o.opacity ?? 1;
  if (o.blink && !live) alpha *= 0.62 + 0.38 * Math.cos(2 * Math.PI * 1.6 * k);
  const lw = Math.max(1, (o.width || 6) * W * 0.001);
  ctx.save();
  ctx.globalAlpha = clamp(alpha, 0, 1);
  ctx.strokeStyle = ctx.fillStyle = o.color;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = lw;
  const reveal = live ? 1 : ease(k / (o.type === 'pen' ? 0.8 : 0.4));
  if (o.type === 'arrow') {
    const x1 = o.x1 * W, y1 = o.y1 * H, x2 = x1 + (o.x2 * W - x1) * reveal, y2 = y1 + (o.y2 * H - y1) * reveal;
    const ang = Math.atan2(o.y2 * H - y1, o.x2 * W - x1), hl = lw * 4.5 + W * 0.01;
    if (reveal > 0.01) {
      ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = lw;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2 - Math.cos(ang) * hl * 0.6, y2 - Math.sin(ang) * hl * 0.6); ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - hl * Math.cos(ang - 0.45), y2 - hl * Math.sin(ang - 0.45));
      ctx.lineTo(x2 - hl * Math.cos(ang + 0.45), y2 - hl * Math.sin(ang + 0.45));
      ctx.closePath(); ctx.fill();
    }
  } else if (o.type === 'pen') {
    const n = Math.ceil(o.pts.length * reveal);
    if (n >= 1) {
      ctx.beginPath();
      ctx.moveTo(o.pts[0][0] * W, o.pts[0][1] * H);
      if (n === 1) ctx.lineTo(o.pts[0][0] * W + 0.1, o.pts[0][1] * H);
      for (let i = 1; i < n; i++) ctx.lineTo(o.pts[i][0] * W, o.pts[i][1] * H);
      ctx.stroke();
    }
  } else if (o.type === 'box' || o.type === 'oval') {
    const r = it.rect;
    ctx.beginPath();
    if (o.type === 'oval') ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(1, r.w / 2), Math.max(1, r.h / 2), 0, 0, Math.PI * 2);
    else ctx.rect(r.x, r.y, r.w, r.h);
    if (o.fill) { ctx.globalAlpha = clamp(alpha, 0, 1) * 0.22; ctx.fill(); ctx.globalAlpha = clamp(alpha, 0, 1); }
    ctx.stroke();
  } else if (o.type === 'spot') {
    const r = it.rect, a = ease(Math.min(k / 0.3, (o.len - k) / 0.3));
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    if (o.shape === 'oval') ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, Math.max(1, r.w / 2), Math.max(1, r.h / 2), 0, 0, Math.PI * 2);
    else ctx.rect(r.x, r.y, r.w, r.h);
    ctx.fillStyle = `rgba(0,0,0,${(o.dim ?? 0.65) * (live ? 1 : a)})`;
    ctx.globalAlpha = 1;
    ctx.fill('evenodd');
    // the covered area is the whole frame: report it as the hole so it can still be picked
  } else if (o.type === 'ripple') {
    const cx = o.x * W, cy = o.y * H;
    ctx.fillStyle = o.color;
    if (live || k < 0.25) { ctx.globalAlpha = 0.9; ctx.beginPath(); ctx.arc(cx, cy, W * 0.008, 0, Math.PI * 2); ctx.fill(); }
    for (let i = 0; i < 3; i++) {
      const q = live ? ((Date.now() / 700 + i * 0.3) % 1) : (k - i * 0.2) / 0.7;
      if (q < 0 || q > 1) continue;
      ctx.globalAlpha = (1 - q) * 0.9;
      ctx.beginPath(); ctx.arc(cx, cy, W * (0.012 + 0.05 * ease(q)), 0, Math.PI * 2); ctx.stroke();
    }
  } else if (o.type === 'sticker') {
    const pop = live ? 1 : Math.min(1, k / 0.25), sc = 0.6 + 0.4 * (1 + 2.7 * Math.pow(pop - 1, 3) + 1.7 * Math.pow(pop - 1, 2));
    ctx.globalAlpha = clamp(alpha * Math.min(1, pop * 2), 0, 1);
    ctx.translate(o.x * W, o.y * H); ctx.scale(sc, sc);
    ctx.font = `${Math.round(o.size * W)}px "Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(o.emoji, 0, 0);
  }
  ctx.restore();
}

// move a mark by a fraction of the frame
export function moveMark(o, dx, dy) {
  const cl = v => clamp(v, -0.2, 1.2);
  if (o.type === 'arrow') { o.x1 = cl(o.x1 + dx); o.x2 = cl(o.x2 + dx); o.y1 = cl(o.y1 + dy); o.y2 = cl(o.y2 + dy); }
  else if (o.type === 'pen') o.pts = o.pts.map(([x, y]) => [x + dx, y + dy]);
  else { o.x = cl(o.x + dx); o.y = cl(o.y + dy); }
}
