// Draws one output frame: background + video + watermark + caption.
// The same function is used for the live preview and for the exported file,
// so what you see is what you get. All sizes are relative to the frame size.
import { activeCue } from './captions.js';
import { insetRect } from './overlays.js';
import { drawMark, zoomTransform } from './marks.js';

export const PRESETS = {
  '16:9-1080': { label: 'YouTube / lecture 16:9 (1920×1080)', w: 1920, h: 1080 },
  '16:9-720':  { label: 'Fast 16:9 (1280×720)', w: 1280, h: 720 },
  '9:16':      { label: 'Insta Story / Reels / Shorts 9:16 (1080×1920)', w: 1080, h: 1920 },
  '4:5':       { label: 'Insta feed 4:5 (1080×1350)', w: 1080, h: 1350 },
  '1:1':       { label: 'Square 1:1 (1080×1080)', w: 1080, h: 1080 },
  'original':  { label: 'Same size as the original video', w: 0, h: 0 },
};

export const FONTS = {
  'Nirmala UI': '"Nirmala UI","Latha","Noto Sans Tamil","Segoe UI",Arial,sans-serif',
  'Latha': '"Latha","Nirmala UI","Noto Sans Tamil",Arial,sans-serif',
  'Segoe UI': '"Segoe UI","Nirmala UI","Noto Sans Tamil",Arial,sans-serif',
  'Arial': 'Arial,"Nirmala UI","Noto Sans Tamil",sans-serif',
  'Georgia (serif)': 'Georgia,"Nirmala UI","Noto Sans Tamil",serif',
  'Impact (bold title)': 'Impact,"Nirmala UI",Arial,sans-serif',
};

export function outputSize(presetKey, vw, vh) {
  const p = PRESETS[presetKey] || PRESETS['16:9-1080'];
  if (!p.w) {
    const e = n => Math.max(2, Math.round(n / 2) * 2);
    return { w: e(vw), h: e(vh) };
  }
  return { w: p.w, h: p.h };
}

let tiny = null;
function tinyCanvas() {
  if (!tiny) { tiny = document.createElement('canvas'); tiny.width = 48; tiny.height = 48; }
  return tiny;
}

// Draw source (video element, VideoFrame, canvas) into destination rect, honouring a rotation
// (0/90/180/270 degrees clockwise) that is stored in phone videos.
function drawRotated(ctx, src, rot, dx, dy, dw, dh, cropRect) {
  // (dx,dy,dw,dh) is where the *displayed* (already rotated) picture goes.
  if (!rot) {
    if (cropRect) ctx.drawImage(src, cropRect.x, cropRect.y, cropRect.w, cropRect.h, dx, dy, dw, dh);
    else ctx.drawImage(src, dx, dy, dw, dh);
    return;
  }
  ctx.save();
  ctx.translate(dx + dw / 2, dy + dh / 2);
  ctx.rotate(rot * Math.PI / 180);
  const swap = rot === 90 || rot === 270;
  const w = swap ? dh : dw, h = swap ? dw : dh;
  ctx.drawImage(src, -w / 2, -h / 2, w, h);
  ctx.restore();
}

function drawVideoLayer(ctx, W, H, src, dispW, dispH, rot, fmt) {
  const scaleFit = Math.min(W / dispW, H / dispH);
  const scaleFill = Math.max(W / dispW, H / dispH);

  if (fmt.fit === 'fill') {
    const dw = dispW * scaleFill, dh = dispH * scaleFill;
    const dx = (W - dw) * (fmt.cropX ?? 0.5), dy = (H - dh) * 0.5;
    drawRotated(ctx, src, rot, dx, dy, dw, dh);
    return;
  }
  // "fit": whole picture visible, with a background around it
  const dw = dispW * scaleFit, dh = dispH * scaleFit;
  const dx = (W - dw) / 2, dy = (H - dh) / 2;
  const letterboxed = Math.abs(dw - W) > 1 || Math.abs(dh - H) > 1;
  if (letterboxed) {
    drawBg(ctx, W, H, src, dispW, dispH, rot, fmt);
  }
  drawRotated(ctx, src, rot, dx, dy, dw, dh);
}

function drawBg(ctx, W, H, src, dispW, dispH, rot, fmt) {
  {
    if (fmt.bg === 'blur') {
      const t = tinyCanvas(), tc = t.getContext('2d');
      const k = Math.max(t.width / dispW, t.height / dispH);
      tc.clearRect(0, 0, t.width, t.height);
      drawRotated(tc, src, rot, (t.width - dispW * k) / 2, (t.height - dispH * k) / 2, dispW * k, dispH * k);
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(t, 0, 0, t.width, t.height, 0, 0, W, H);
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    } else {
      ctx.fillStyle = fmt.bg === 'color' ? (fmt.color || '#000') : '#000';
      ctx.fillRect(0, 0, W, H);
    }
  }
}

// ---- layers inside a rectangle (inset video, or the main video while swapped) ----
function rrPath(ctx, r, rad) {
  ctx.beginPath();
  if (rad <= 0) { ctx.rect(r.x, r.y, r.w, r.h); return; }
  rad = Math.min(rad, r.w / 2, r.h / 2);
  ctx.moveTo(r.x + rad, r.y);
  ctx.arcTo(r.x + r.w, r.y, r.x + r.w, r.y + r.h, rad);
  ctx.arcTo(r.x + r.w, r.y + r.h, r.x, r.y + r.h, rad);
  ctx.arcTo(r.x, r.y + r.h, r.x, r.y, rad);
  ctx.arcTo(r.x, r.y, r.x + r.w, r.y, rad);
  ctx.closePath();
}
function drawLayerRect(ctx, W, src, rot, sw, sh, r, mode, shape, border, alpha) {
  const rad = shape === 'circle' ? Math.min(r.w, r.h) / 2 : shape === 'round' ? Math.min(r.w, r.h) * 0.08 : 0;
  ctx.save();
  ctx.globalAlpha = alpha;
  if (border) { // soft shadow under the window
    ctx.shadowColor = 'rgba(0,0,0,0.45)'; ctx.shadowBlur = W * 0.012; ctx.shadowOffsetY = W * 0.004;
    ctx.fillStyle = '#000'; rrPath(ctx, r, rad); ctx.fill();
    ctx.shadowColor = 'transparent';
  }
  rrPath(ctx, r, rad); ctx.clip();
  const k = mode === 'cover' ? Math.max(r.w / sw, r.h / sh) : Math.min(r.w / sw, r.h / sh);
  const dw = sw * k, dh = sh * k;
  drawRotated(ctx, src, rot, r.x + (r.w - dw) / 2, r.y + (r.h - dh) / 2, dw, dh);
  ctx.restore();
  if (border) {
    ctx.save(); ctx.globalAlpha = alpha; ctx.strokeStyle = '#fff'; ctx.lineWidth = Math.max(2, W * 0.004);
    rrPath(ctx, r, rad); ctx.stroke(); ctx.restore();
  }
}
const lerpRect = (a, b, s) => ({ x: a.x + (b.x - a.x) * s, y: a.y + (b.y - a.y) * s, w: a.w + (b.w - a.w) * s, h: a.h + (b.h - a.h) * s });
const backOut = x => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };

function drawImageItem(ctx, W, H, it) {
  const o = it.o, im = it.im;
  const w = o.w * W, h = w * im.h / im.w;
  let alpha = o.opacity ?? 1, sc = 1;
  if (o.anim && o.anim !== 'none') {
    const inK = Math.min(1, it.k / 0.35), outK = Math.min(1, (o.len - it.k) / 0.25);
    alpha *= Math.max(0, Math.min(inK, outK));
    if (o.anim === 'pop') sc = 0.6 + 0.4 * backOut(inK);
  }
  it.rect = { x: o.x * W - w / 2, y: o.y * H - h / 2, w, h };
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
  ctx.translate(o.x * W, o.y * H);
  ctx.rotate((o.rot || 0) * Math.PI / 180);
  ctx.scale(sc, sc);
  ctx.drawImage(im.src, -w / 2, -h / 2, w, h);
  ctx.restore();
}

export function setFont(ctx, px, family, bold) {
  ctx.font = `${bold ? 'bold ' : ''}${px}px ${family}`;
}

export function drawWatermark(ctx, W, H, wm, img) {
  if (!wm) return;
  const rad = (wm.rot || 0) * Math.PI / 180;
  let w = 0, h = 0, px = 0, lines = null, lh = 0;
  if (wm.type === 'image') {
    if (!(img && img.width)) return;
    w = (wm.size / 100) * W;
    h = w * img.height / img.width;
  } else {
    px = (wm.size / 100) * W;
    setFont(ctx, px, FONTS[wm.font] || FONTS['Nirmala UI'], wm.bold);
    lines = String(wm.text || '').split('\n');
    lh = px * 1.2;
    w = Math.max(...lines.map(l => ctx.measureText(l).width)) + px * 0.2;
    h = lines.length * lh;
  }
  // keep the whole watermark inside the frame, whatever its size
  const bw = Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad));
  const bh = Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad));
  const m = Math.min(W, H) * 0.02;
  const cx = bw >= W - 2 * m ? W / 2 : Math.max(bw / 2 + m, Math.min(W - bw / 2 - m, wm.x * W));
  const cy = bh >= H - 2 * m ? H / 2 : Math.max(bh / 2 + m, Math.min(H - bh / 2 - m, wm.y * H));

  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, wm.opacity ?? 0.7));
  ctx.translate(cx, cy);
  ctx.rotate(rad);
  if (wm.type === 'image') {
    ctx.drawImage(img, -w / 2, -h / 2, w, h);
  } else {
    setFont(ctx, px, FONTS[wm.font] || FONTS['Nirmala UI'], wm.bold);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const y0 = -((lines.length - 1) * lh) / 2;
    lines.forEach((ln, i) => {
      const y = y0 + i * lh;
      if (wm.shadow) {
        ctx.shadowColor = 'rgba(0,0,0,0.6)';
        ctx.shadowBlur = px * 0.12;
        ctx.shadowOffsetX = px * 0.04;
        ctx.shadowOffsetY = px * 0.04;
      }
      if (wm.outline) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(2, px * 0.12);
        ctx.strokeStyle = wm.outlineColor || '#000000';
        ctx.strokeText(ln, 0, y);
      }
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = wm.color || '#ffffff';
      ctx.fillText(ln, 0, y);
    });
  }
  ctx.restore();
}

export function wrapText(ctx, text, maxW) {
  const out = [];
  for (const para of String(text).split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    let cur = '';
    for (const w of words) {
      const test = cur ? cur + ' ' + w : w;
      if (cur && ctx.measureText(test).width > maxW) { out.push(cur); cur = w; }
      else cur = test;
    }
    if (cur) out.push(cur);
  }
  return out.length ? out : [''];
}

export function drawCaption(ctx, W, H, cue, st) {
  if (!cue || !cue.text) return;
  const base = Math.min(W, H);
  const px = (st.size / 100) * base;
  ctx.save();
  setFont(ctx, px, FONTS[st.font] || FONTS['Nirmala UI'], st.bold);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const maxW = W * 0.88;
  const lines = wrapText(ctx, cue.text, maxW);
  const lh = px * 1.3;
  const blockH = lines.length * lh;
  const widest = Math.max(...lines.map(l => ctx.measureText(l).width));
  const pad = px * 0.35;
  const cx = W / 2;
  let cy;
  if (st.pos === 'top') cy = H * (st.margin / 100) + blockH / 2 + pad;
  else if (st.pos === 'middle') cy = H / 2;
  else cy = H - H * (st.margin / 100) - blockH / 2 - pad;

  if (st.bgOpacity > 0) {
    ctx.fillStyle = `rgba(0,0,0,${st.bgOpacity})`;
    const bw = widest + pad * 2, bh = blockH + pad * 1.2;
    const r = px * 0.25, x = cx - bw / 2, y = cy - bh / 2;
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + bw, y, x + bw, y + bh, r);
    ctx.arcTo(x + bw, y + bh, x, y + bh, r);
    ctx.arcTo(x, y + bh, x, y, r);
    ctx.arcTo(x, y, x + bw, y, r);
    ctx.closePath();
    ctx.fill();
  }
  lines.forEach((ln, i) => {
    const y = cy - blockH / 2 + lh * (i + 0.5);
    if (st.outline) {
      ctx.lineJoin = 'round';
      ctx.lineWidth = Math.max(2, px * 0.14);
      ctx.strokeStyle = '#000';
      ctx.strokeText(ln, cx, y);
    }
    ctx.fillStyle = st.color || '#ffffff';
    ctx.fillText(ln, cx, y);
  });
  ctx.restore();
}

// ctx: 2d context of a W x H canvas.
// src: <video>, VideoFrame or canvas; dispW/dispH: size of the picture as it should be displayed
// rot: rotation to apply to src (only needed for VideoFrame from rotated phone videos)
// t: time in seconds on the timeline
// ov: overlays for this frame (see overlays.js frameOverlays), optional
export function renderFrame(ctx, W, H, src, dispW, dispH, rot, project, resources, t, ov) {
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const zt = zoomTransform(project, t, W, H);
  if (zt) { ctx.save(); ctx.translate(zt.tx, zt.ty); ctx.scale(zt.s, zt.s); }
  const pips = (ov || []).filter(x => x.kind === 'pip');
  const swapper = pips.find(p => p.s > 0.001);
  const full = { x: 0, y: 0, w: W, h: H };
  if (swapper && src) {
    // main and inset trade places: both move and resize smoothly
    const fmt = project.format, s = swapper.s;
    if (fmt.fit !== 'fill') drawBg(ctx, W, H, src, dispW, dispH, rot, fmt);
    const inset = insetRect(swapper.o, W, H, swapper.sw, swapper.sh);
    swapper.rect = lerpRect(inset, full, s);
    const mainR = lerpRect(full, inset, s), mode = fmt.fit === 'fill' ? 'cover' : 'contain';
    const drawMain = () => drawLayerRect(ctx, W, src, rot, dispW, dispH, mainR, mode, s > 0.02 ? swapper.o.shape : 'rect', s > 0.02 && swapper.o.border, 1);
    const drawPip = () => drawLayerRect(ctx, W, swapper.src, swapper.rot, swapper.sw, swapper.sh, swapper.rect, 'cover', s < 0.98 ? swapper.o.shape : 'rect', s < 0.98 && swapper.o.border, swapper.o.opacity ?? 1);
    if (s < 0.5) { drawMain(); drawPip(); } else { drawPip(); drawMain(); }
  } else if (src) {
    drawVideoLayer(ctx, W, H, src, dispW, dispH, rot, project.format);
  }
  for (const it of ov || []) {
    if (it === swapper) continue;
    if (it.kind === 'pip') {
      it.rect = insetRect(it.o, W, H, it.sw, it.sh);
      drawLayerRect(ctx, W, it.src, it.rot, it.sw, it.sh, it.rect, 'cover', it.o.shape, it.o.border, it.o.opacity ?? 1);
    } else if (it.kind === 'mark') drawMark(ctx, W, H, it);
    else drawImageItem(ctx, W, H, it);
  }
  if (zt) ctx.restore();
  if (project.wm.enabled && resources.wm) drawWatermark(ctx, W, H, resources.wm, resources.wmImage);
  if (project.captions.enabled) {
    drawCaption(ctx, W, H, activeCue(project.captions.cues, t), project.captions.style);
  }
}
