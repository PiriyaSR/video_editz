// Title cards and picture slides: a card is generated on a canvas (no video file behind it).
//   card = { text, font, size, color, bold, outline, shadow, pos, box, zoom, dur,
//            bg: { kind: 'solid'|'gradient'|'image', color, color2, imgId, imgName, fit: 'fit'|'fill' } }
import { FONTS, wrapText, setFont } from './render.js';

export const newCard = (over = {}) => ({
  text: 'Your title', font: 'Nirmala UI', size: 8, color: '#ffffff', bold: true, outline: false, shadow: true,
  pos: 'middle', box: 0, zoom: 'none', fadeIn: 0, fadeOut: 0, dur: 3,
  bg: { kind: 'solid', color: '#1e3a8a', color2: '#0f172a', imgId: null, imgName: '', fit: 'fit' },
  ...over,
  ...(over.bg ? { bg: { kind: 'solid', color: '#1e3a8a', color2: '#0f172a', imgId: null, imgName: '', fit: 'fit', ...over.bg } } : {}),
});

let tiny = null;
const tinyCanvas = () => tiny || (tiny = Object.assign(document.createElement('canvas'), { width: 48, height: 48 }));

function drawPicture(ctx, W, H, im, fit, zoom, p) {
  if (!im) {
    ctx.fillStyle = '#222'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#999'; ctx.font = `${Math.round(H * 0.04)}px Segoe UI, Arial`; ctx.textAlign = 'center';
    ctx.fillText('Picture not found: choose it again', W / 2, H / 2);
    return;
  }
  const z = zoom === 'in' ? 1 + 0.08 * p : zoom === 'out' ? 1.08 - 0.08 * p : 1;
  if (fit !== 'fill') {
    // blurred copy behind, so the empty sides are not plain black
    const t = tinyCanvas(), tc = t.getContext('2d');
    const k = Math.max(t.width / im.w, t.height / im.h);
    tc.drawImage(im.src, (t.width - im.w * k) / 2, (t.height - im.h * k) / 2, im.w * k, im.h * k);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(t, 0, 0, t.width, t.height, 0, 0, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(0, 0, W, H);
  }
  const s = (fit === 'fill' ? Math.max(W / im.w, H / im.h) : Math.min(W / im.w, H / im.h)) * z;
  const dw = im.w * s, dh = im.h * s;
  ctx.drawImage(im.src, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

// p = how far through the card we are (0..1), used by the slow zoom
export function drawCard(ctx, W, H, card, p, images) {
  const bg = card.bg || {};
  ctx.save();
  if (bg.kind === 'image') {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
    drawPicture(ctx, W, H, images && images.get(bg.imgId), bg.fit, card.zoom, Math.max(0, Math.min(1, p || 0)));
  } else if (bg.kind === 'gradient') {
    const g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, bg.color || '#1e3a8a'); g.addColorStop(1, bg.color2 || '#0f172a');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
  } else {
    ctx.fillStyle = bg.color || '#1e3a8a'; ctx.fillRect(0, 0, W, H);
  }
  const text = String(card.text || '');
  const pp = Math.max(0, Math.min(1, p || 0));
  const tz = card.zoom === 'in' ? 1 + 0.18 * pp : card.zoom === 'out' ? 1.18 - 0.18 * pp : 1; // the text zooms too
  if (text.trim()) {
    ctx.save();
    ctx.translate(W / 2, H / 2); ctx.scale(tz, tz); ctx.translate(-W / 2, -H / 2);
    const px = (card.size / 100) * Math.min(W, H);
    setFont(ctx, px, FONTS[card.font] || FONTS['Nirmala UI'], card.bold);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    const lines = wrapText(ctx, text, W * 0.84), lh = px * 1.3, bh = lines.length * lh;
    const cy = card.pos === 'top' ? H * 0.14 + bh / 2 : card.pos === 'bottom' ? H * 0.88 - bh / 2 : H / 2;
    if (card.box > 0) {
      const bw = Math.max(...lines.map(l => ctx.measureText(l).width)) + px, r = px * 0.25, x = W / 2 - bw / 2, y = cy - bh / 2 - px * 0.3, h = bh + px * 0.6;
      ctx.fillStyle = `rgba(0,0,0,${card.box})`;
      ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + bw, y, x + bw, y + h, r); ctx.arcTo(x + bw, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + bw, y, r); ctx.closePath(); ctx.fill();
    }
    lines.forEach((ln, i) => {
      const y = cy - bh / 2 + lh * (i + 0.5);
      if (card.shadow) { ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = px * 0.12; ctx.shadowOffsetX = px * 0.04; ctx.shadowOffsetY = px * 0.04; }
      if (card.outline) { ctx.lineJoin = 'round'; ctx.lineWidth = Math.max(2, px * 0.12); ctx.strokeStyle = '#000'; ctx.strokeText(ln, W / 2, y); }
      ctx.fillStyle = card.color || '#fff';
      ctx.fillText(ln, W / 2, y);
      ctx.shadowColor = 'transparent';
    });
    ctx.restore();
  }
  // fade in from black / fade out to black (seconds)
  const dur = Math.max(0.001, card.dur || 1), t = pp * dur;
  let a = 1;
  if (card.fadeIn > 0) a = Math.min(a, t / card.fadeIn);
  if (card.fadeOut > 0) a = Math.min(a, (dur - t) / card.fadeOut);
  if (a < 1) { ctx.fillStyle = `rgba(0,0,0,${1 - Math.max(0, a)})`; ctx.fillRect(0, 0, W, H); }
  ctx.restore();
}
