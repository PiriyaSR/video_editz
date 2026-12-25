// Minimal ZIP maker/reader, no compression ("stored"), so even multi-GB videos are streamed without
// being loaded into memory. Uses the ZIP64 layout so files over 4 GB work too.
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(buf, crc = 0) {
  let c = crc ^ 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
const enc = new TextEncoder(), dec = new TextDecoder();
const u64 = (dv, o, n) => { dv.setUint32(o, n % 4294967296, true); dv.setUint32(o + 4, Math.floor(n / 4294967296), true); };
const r64 = (dv, o) => dv.getUint32(o, true) + dv.getUint32(o + 4, true) * 4294967296;
const DOS_DATE = 0x0021; // 1980-01-01 (dates are not needed)

// A place to write to: a file on disk (FileSystemWritableFileStream) or memory.
export function memorySink() {
  const parts = [];
  return { write: async u8 => { parts.push(u8.slice()); }, blob: type => new Blob(parts, { type: type || 'application/zip' }), close: async () => {} };
}

export class ZipWriter {
  constructor(sink) { this.sink = sink; this.pos = 0; this.entries = []; }
  async _w(u8) { await this.sink.write(u8); this.pos += u8.length; }

  async addBytes(name, u8) { return this.addBlob(name, new Blob([u8])); }
  async addText(name, text) { return this.addBytes(name, enc.encode(text)); }

  // onBytes(n) is called with the number of bytes just written (for progress bars)
  async addBlob(name, blob, onBytes) {
    const nm = enc.encode(name), offset = this.pos;
    const h = new Uint8Array(30 + nm.length + 20), dv = new DataView(h.buffer);
    dv.setUint32(0, 0x04034b50, true); dv.setUint16(4, 45, true); dv.setUint16(6, 0x0808, true);
    dv.setUint16(8, 0, true); dv.setUint16(10, 0, true); dv.setUint16(12, DOS_DATE, true);
    dv.setUint32(14, 0, true); dv.setUint32(18, 0xFFFFFFFF, true); dv.setUint32(22, 0xFFFFFFFF, true);
    dv.setUint16(26, nm.length, true); dv.setUint16(28, 20, true);
    h.set(nm, 30);
    dv.setUint16(30 + nm.length, 1, true); dv.setUint16(32 + nm.length, 16, true); // zip64 extra (sizes follow in the descriptor)
    await this._w(h);
    let crc = 0, size = 0;
    const rd = blob.stream().getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      crc = crc32(value, crc);
      size += value.length;
      await this._w(value);
      if (onBytes) onBytes(value.length);
    }
    const d = new Uint8Array(24), dd = new DataView(d.buffer);
    dd.setUint32(0, 0x08074b50, true); dd.setUint32(4, crc, true); u64(dd, 8, size); u64(dd, 16, size);
    await this._w(d);
    this.entries.push({ nm, crc, size, offset });
  }

  async finish() {
    const cdStart = this.pos;
    for (const e of this.entries) {
      const c = new Uint8Array(46 + e.nm.length + 28), dv = new DataView(c.buffer);
      dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 45, true); dv.setUint16(6, 45, true); dv.setUint16(8, 0x0808, true);
      dv.setUint16(10, 0, true); dv.setUint16(12, 0, true); dv.setUint16(14, DOS_DATE, true);
      dv.setUint32(16, e.crc, true); dv.setUint32(20, 0xFFFFFFFF, true); dv.setUint32(24, 0xFFFFFFFF, true);
      dv.setUint16(28, e.nm.length, true); dv.setUint16(30, 28, true); dv.setUint16(32, 0, true);
      dv.setUint16(34, 0, true); dv.setUint16(36, 0, true); dv.setUint32(38, 0, true); dv.setUint32(42, 0xFFFFFFFF, true);
      c.set(e.nm, 46);
      const x = 46 + e.nm.length;
      dv.setUint16(x, 1, true); dv.setUint16(x + 2, 24, true);
      u64(dv, x + 4, e.size); u64(dv, x + 12, e.size); u64(dv, x + 20, e.offset);
      await this._w(c);
    }
    const cdSize = this.pos - cdStart, z64 = this.pos;
    const t = new Uint8Array(56 + 20 + 22), dv = new DataView(t.buffer);
    dv.setUint32(0, 0x06064b50, true); u64(dv, 4, 44); dv.setUint16(12, 45, true); dv.setUint16(14, 45, true);
    dv.setUint32(16, 0, true); dv.setUint32(20, 0, true);
    u64(dv, 24, this.entries.length); u64(dv, 32, this.entries.length); u64(dv, 40, cdSize); u64(dv, 48, cdStart);
    dv.setUint32(56, 0x07064b50, true); dv.setUint32(60, 0, true); u64(dv, 64, z64); dv.setUint32(72, 1, true);
    dv.setUint32(76, 0x06054b50, true); dv.setUint16(80, 0, true); dv.setUint16(82, 0, true);
    dv.setUint16(84, 0xFFFF, true); dv.setUint16(86, 0xFFFF, true); dv.setUint32(88, 0xFFFFFFFF, true); dv.setUint32(92, 0xFFFFFFFF, true);
    dv.setUint16(96, 0, true);
    await this._w(t);
    await this.sink.close();
  }
}

// Read the list of files inside a zip (a File or Blob) without loading it.
export async function readZip(file) {
  const size = file.size;
  if (size < 22) throw new Error('This is not a zip file.');
  const tailLen = Math.min(size, 65536 + 22 + 20);
  const tail = new Uint8Array(await file.slice(size - tailLen).arrayBuffer());
  const tv = new DataView(tail.buffer);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tv.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('This is not a zip file, or it is damaged.');
  let n = tv.getUint16(e + 10, true), cdSize = tv.getUint32(e + 12, true), cdOff = tv.getUint32(e + 16, true);
  if (n === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
    if (e < 20 || tv.getUint32(e - 20, true) !== 0x07064b50) throw new Error('This zip file is damaged.');
    const z = r64(tv, e - 20 + 8);
    const zb = new DataView(await file.slice(z, z + 56).arrayBuffer());
    if (zb.getUint32(0, true) !== 0x06064b50) throw new Error('This zip file is damaged.');
    n = r64(zb, 32); cdSize = r64(zb, 40); cdOff = r64(zb, 48);
  }
  const cd = new Uint8Array(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dv = new DataView(cd.buffer);
  const entries = [];
  let p = 0;
  for (let i = 0; i < n; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('This zip file is damaged.');
    const method = dv.getUint16(p + 10, true);
    let csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true), offset = dv.getUint32(p + 42, true);
    const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const name = dec.decode(cd.subarray(p + 46, p + 46 + nl));
    let x = p + 46 + nl; const xe = x + el;
    while (x + 4 <= xe) {
      const id = dv.getUint16(x, true), len = dv.getUint16(x + 2, true);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xFFFFFFFF) { usize = r64(dv, q); q += 8; }
        if (csize === 0xFFFFFFFF) { csize = r64(dv, q); q += 8; }
        if (offset === 0xFFFFFFFF) { offset = r64(dv, q); q += 8; }
      }
      x += 4 + len;
    }
    entries.push({ name, method, size: usize, csize, offset });
    p += 46 + nl + el + cl;
  }
  return entries;
}

// The bytes of one file inside the zip, as a Blob that is read from disk only when used.
export async function zipEntryBlob(file, entry, type) {
  if (entry.method !== 0) throw new Error('This zip was not made by this editor (it is compressed).');
  const h = new DataView(await file.slice(entry.offset, entry.offset + 30).arrayBuffer());
  if (h.getUint32(0, true) !== 0x04034b50) throw new Error('This zip file is damaged.');
  const start = entry.offset + 30 + h.getUint16(26, true) + h.getUint16(28, true);
  return file.slice(start, start + entry.size, type || '');
}
export async function zipEntryText(file, entry) { return (await zipEntryBlob(file, entry)).text(); }
