// Plays the whole timeline like it was one video, even when the clips come from different video files.
// Each source video has its own <video> element; this object switches between them as the playhead moves.
// It offers the same basics as a <video> element (currentTime, play, pause, ...), but in TIMELINE seconds.
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const spd = c => (c.speed > 0 ? c.speed : 1);
const len = c => (c.out - c.in) / spd(c);

export class TimelinePlayer {
  constructor(getSource) {
    this.getSource = getSource; // id -> { el } or undefined when the file is missing
    this.clips = []; this.starts = []; this.total = 0;
    this.idx = 0; this.el = null; this.playing = false;
    this._vol = 1; this._muted = false; this._l = {}; this._fake = null; this._pre = -1;
  }
  addEventListener(t, f) { (this._l[t] = this._l[t] || []).push(f); }
  removeEventListener(t, f) { this._l[t] = (this._l[t] || []).filter(x => x !== f); }
  _emit(t) { (this._l[t] || []).slice().forEach(f => { try { f(); } catch (e) { console.error(e); } }); }
  _soon(t) { setTimeout(() => this._emit(t), 0); }

  setClips(clips) {
    this.clips = clips;
    let a = 0;
    this.starts = clips.map(c => { const s = a; a += len(c); return s; });
    this.total = a;
    if (this.idx >= clips.length) this.idx = Math.max(0, clips.length - 1);
  }
  get duration() { return this.total; }
  get paused() { return !this.playing; }
  get videoWidth() { return this.el ? this.el.videoWidth : 0; }
  get videoHeight() { return this.el ? this.el.videoHeight : 0; }
  get readyState() { return this.el ? this.el.readyState : 0; }
  get volume() { return this._vol; }
  set volume(v) { this._vol = v; if (this.el) this.el.volume = v; }
  get muted() { return this._muted; }
  set muted(m) { this._muted = m; if (this.el) this.el.muted = m; }

  get currentTime() {
    const c = this.clips[this.idx];
    if (!c) return 0;
    const d = len(c);
    let local = 0;
    if (this._fake) local = Math.min(d, this._fake.t0 + (this.playing ? (performance.now() - this._fake.at) / 1000 : 0));
    else if (this.el) local = clamp((this.el.currentTime - c.in) / spd(c), 0, d);
    return this.starts[this.idx] + local;
  }
  set currentTime(T) { this.seek(T); }

  frame() {
    if (this.el && this.el.readyState >= 2) return { el: this.el, w: this.el.videoWidth, h: this.el.videoHeight };
    return null;
  }

  seek(T) {
    if (!this.clips.length) return;
    T = clamp(T, 0, this.total);
    let i = this.clips.length - 1;
    for (let k = 0; k < this.clips.length; k++) {
      if (T < this.starts[k] + len(this.clips[k])) { i = k; break; }
    }
    const c = this.clips[i];
    this._go(i, c.in + clamp(T - this.starts[i], 0, len(c)) * spd(c));
  }

  _go(i, srcTime) {
    const c = this.clips[i], src = this.getSource(c.src);
    if (this.el && (!src || src.el !== this.el)) { try { this.el.pause(); } catch (e) { /* ignore */ } }
    this.idx = i;
    this._pre = -1;
    if (!src || !src.el) {
      this.el = null;
      this._fake = { t0: (srcTime - c.in) / spd(c), at: performance.now() };
      this._soon('seeked');
      return;
    }
    this._fake = null;
    const el = src.el;
    this.el = el;
    el.volume = this._vol; el.muted = this._muted;
    try { el.preservesPitch = true; el.playbackRate = spd(c); } catch (e) { /* ignore */ }
    if (Math.abs(el.currentTime - srcTime) < 0.001) this._soon('seeked');
    else { el.addEventListener('seeked', () => this._emit('seeked'), { once: true }); el.currentTime = srcTime; }
    if (this.playing) el.play().catch(() => {});
  }

  play() {
    if (!this.clips.length) return;
    if (this.currentTime >= this.total - 0.03) this.seek(0);
    this.playing = true;
    if (this.el) this.el.play().catch(() => {});
    else if (this._fake) this._fake.at = performance.now();
    this._emit('play');
  }
  pause() {
    if (!this.playing) return;
    const T = this.currentTime;
    this.playing = false;
    if (this.el) this.el.pause();
    else if (this._fake) this._fake.t0 = T - this.starts[this.idx];
    this._emit('pause');
  }

  // Call this every animation frame while playing: moves on to the next clip when one ends.
  tick() {
    if (!this.playing || !this.clips.length) return;
    const c = this.clips[this.idx], d = len(c);
    const local = this._fake ? this.currentTime - this.starts[this.idx] : (this.el ? (this.el.currentTime - c.in) / spd(c) : d);
    if (local > d - 1.2) this._preload();
    if (local >= d - 0.02 || (this.el && this.el.ended)) this._advance();
  }
  _preload() { // get the next video ready on its first frame, so the switch is quick
    const n = this.idx + 1;
    if (n >= this.clips.length || this._pre === n) return;
    const s2 = this.getSource(this.clips[n].src);
    if (s2 && s2.el && s2.el !== this.el) { this._pre = n; s2.el.currentTime = this.clips[n].in; }
  }
  _advance() {
    const n = this.idx + 1;
    if (n >= this.clips.length) {
      const last = this.clips[this.idx];
      this.pause();
      this._go(this.idx, last.out);
      return;
    }
    const nx = this.clips[n], s1 = this.getSource(this.clips[this.idx].src), s2 = this.getSource(nx.src);
    if (s1 && s2 && s1 === s2 && s1.el && Math.abs(s1.el.currentTime - nx.in) < 0.08) { this.idx = n; try { s1.el.playbackRate = spd(nx); } catch (e) { /* ignore */ } return; } // continues seamlessly
    this._go(n, nx.in);
  }
}
