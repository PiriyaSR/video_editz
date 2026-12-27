// Change the speed of sound without changing its pitch (WSOLA time stretching).
// speed 2 = twice as fast (half as long), 0.5 = half speed. Works on a stream of Float32Array channels at 48 kHz.
export class TimeStretch {
  constructor(nch, speed, N = 2048) {
    this.nch = nch; this.speed = speed; this.N = N; this.Hs = N / 2; this.tol = 512;
    this.win = new Float32Array(N);
    for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / N);
    this.inBuf = Array.from({ length: nch }, () => new Float32Array(0));
    this.inBase = 0;      // absolute index of inBuf[0]
    this.inTotal = 0;     // samples received so far
    this.k = 0;           // next frame number
    this.prev = 0;        // chosen start (absolute) of the previous frame
    this.outAcc = Array.from({ length: nch }, () => new Float32Array(N)); // overlap-add accumulator for [k*Hs, k*Hs+N)
    this.emitted = 0;
    this.done = false;
  }
  _append(chans) {
    for (let c = 0; c < this.nch; c++) {
      const src = chans[Math.min(c, chans.length - 1)], old = this.inBuf[c];
      const n = new Float32Array(old.length + src.length);
      n.set(old); n.set(src, old.length);
      this.inBuf[c] = n;
    }
    this.inTotal += chans[0].length;
  }
  _drop(before) { // forget input older than absolute index `before`
    const cut = before - this.inBase;
    if (cut <= 0) return;
    for (let c = 0; c < this.nch; c++) this.inBuf[c] = this.inBuf[c].slice(cut);
    this.inBase = before;
  }
  _frames(final) {
    const { N, Hs, tol, win, nch } = this;
    const out = Array.from({ length: nch }, () => []);
    for (;;) {
      const nominal = Math.round(this.k * Hs * this.speed);
      const need = nominal + tol + N;
      if (this.inTotal < need) { if (!final || nominal - tol >= this.inTotal) break; }
      let start = nominal;
      if (this.k > 0) {
        // pick the start near `nominal` whose beginning best continues the previous frame
        const ref = this.prev + Hs, a0 = this.inBase, x = this.inBuf[0];
        let best = -Infinity;
        const lo = Math.max(nominal - tol, 0), hi = nominal + tol;
        for (let cand = lo; cand <= hi; cand += 2) {
          let sum = 0;
          for (let i = 0; i < Hs; i += 2) {
            const r = ref + i - a0, q = cand + i - a0;
            const rv = r >= 0 && r < x.length ? x[r] : 0, qv = q >= 0 && q < x.length ? x[q] : 0;
            sum += rv * qv;
          }
          if (sum > best) { best = sum; start = cand; }
        }
      }
      // overlap-add the frame
      for (let c = 0; c < nch; c++) {
        const buf = this.inBuf[c], acc = this.outAcc[c];
        for (let i = 0; i < N; i++) {
          const q = start + i - this.inBase;
          const v = q >= 0 && q < buf.length ? buf[q] : 0;
          acc[i] += v * (this.k === 0 && i < Hs ? 1 : win[i]);
        }
      }
      // the first half of the accumulator is now complete
      for (let c = 0; c < nch; c++) {
        out[c].push(this.outAcc[c].slice(0, Hs));
        this.outAcc[c].copyWithin(0, Hs);
        this.outAcc[c].fill(0, N - Hs);
      }
      this.prev = start; this.k++;
      this._drop(Math.max(this.inBase, Math.min(this.prev, Math.round(this.k * Hs * this.speed) - tol) - 4));
    }
    return out.map(parts => { const n = parts.reduce((s, p) => s + p.length, 0), r = new Float32Array(n); let o = 0; for (const p of parts) { r.set(p, o); o += p.length; } return r; });
  }
  push(chans) {
    this._append(chans);
    const out = this._frames(false);
    this.emitted += out[0].length;
    return out;
  }
  // end of the sound: returns the rest, so that the total is inTotal / speed samples
  flush() {
    const want = Math.round(this.inTotal / this.speed);
    const out = this._frames(true);
    let have = this.emitted + out[0].length;
    const fin = out;
    if (have > want) { const cut = have - want; return fin.map(a => a.subarray(0, Math.max(0, a.length - cut))); }
    if (have < want) { // pad with silence
      const pad = want - have;
      return fin.map(a => { const r = new Float32Array(a.length + pad); r.set(a); return r; });
    }
    return fin;
  }
}
