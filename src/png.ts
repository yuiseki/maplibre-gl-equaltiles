/**
 * A minimal PNG writer for 8-bit RGB images. The pixels are stored uncompressed (DEFLATE "stored"
 * blocks): the image never leaves the page, so writing fast matters more than size.
 */

const CRC_T0 = new Uint32Array(256);
const CRC_T1 = new Uint32Array(256);
const CRC_T2 = new Uint32Array(256);
const CRC_T3 = new Uint32Array(256);
(() => {
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_T0[n] = c >>> 0;
  }
  for (let n = 0; n < 256; n++) {
    let c = CRC_T0[n];
    c = CRC_T0[c & 0xff] ^ (c >>> 8);
    CRC_T1[n] = c >>> 0;
    c = CRC_T0[c & 0xff] ^ (c >>> 8);
    CRC_T2[n] = c >>> 0;
    c = CRC_T0[c & 0xff] ^ (c >>> 8);
    CRC_T3[n] = c >>> 0;
  }
})();

/** Slicing-by-4 CRC-32. */
function crc32(b: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  let i = start;
  const end4 = end - 3;
  while (i < end4) {
    c ^= b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
    c = CRC_T3[c & 0xff] ^ CRC_T2[(c >>> 8) & 0xff] ^ CRC_T1[(c >>> 16) & 0xff] ^ CRC_T0[c >>> 24];
    i += 4;
  }
  while (i < end) c = CRC_T0[(c ^ b[i++]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Encodes width x height RGB pixels (3 bytes each, row-major) as a PNG file. */
export function encodePng(width: number, height: number, rgb: Uint8Array): Uint8Array {
  const rowBytes = 3 * width;
  const rowLen = rowBytes + 1;
  const rawLen = rowLen * height;
  const blocks = Math.max(1, Math.ceil(rawLen / 65535));
  const zlibLen = 2 + rawLen + 5 * blocks + 4;
  const out = new Uint8Array(8 + (12 + 13) + (12 + zlibLen) + 12);
  const dv = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let p = 8;
  const chunk = (type: string, len: number, fill: (at: number) => void) => {
    dv.setUint32(p, len);
    for (let i = 0; i < 4; i++) out[p + 4 + i] = type.charCodeAt(i);
    fill(p + 8);
    dv.setUint32(p + 8 + len, crc32(out, p + 4, p + 8 + len));
    p += 12 + len;
  };
  chunk("IHDR", 13, (at) => {
    dv.setUint32(at, width); dv.setUint32(at + 4, height);
    out.set([8, 2, 0, 0, 0], at + 8); // 8 bits, RGB, deflate, no filter method, no interlace
  });
  chunk("IDAT", zlibLen, (at) => {
    out[at] = 0x78; out[at + 1] = 0x01;
    let q = at + 2, done = 0, a = 1, b = 0;
    // Raw scanlines (filter byte 0 then the row), split into stored blocks of at most 65535 bytes.
    let row = 0, inRow = 0;
    while (done < rawLen || done === 0) {
      const n = Math.min(65535, rawLen - done);
      out[q] = done + n === rawLen ? 1 : 0;
      out[q + 1] = n & 255; out[q + 2] = n >> 8; out[q + 3] = ~n & 255; out[q + 4] = (~n >> 8) & 255;
      q += 5;
      const blockStart = q;
      let rem = n;
      while (rem > 0) {
        if (inRow === 0) {
          out[q++] = 0;
          inRow = 1;
          rem--;
          if (rem === 0) break;
        }
        const avail = rowLen - inRow;
        const take = rem < avail ? rem : avail;
        const srcOff = row * rowBytes + (inRow - 1);
        out.set(rgb.subarray(srcOff, srcOff + take), q);
        q += take;
        rem -= take;
        inRow += take;
        if (inRow === rowLen) { inRow = 0; row++; }
      }
      // Adler-32 with deferred modulo (every 5552 bytes, the max without 32-bit overflow).
      let i = blockStart;
      const blockEnd = blockStart + n;
      while (i < blockEnd) {
        const chunkEnd = i + 5552 < blockEnd ? i + 5552 : blockEnd;
        const chunkEnd4 = chunkEnd - 3;
        while (i < chunkEnd4) {
          a += out[i]; b += a;
          a += out[i + 1]; b += a;
          a += out[i + 2]; b += a;
          a += out[i + 3]; b += a;
          i += 4;
        }
        while (i < chunkEnd) { a += out[i++]; b += a; }
        a %= 65521;
        b %= 65521;
      }
      done += n;
      if (n === 0) break;
    }
    dv.setUint32(q, ((b << 16) | a) >>> 0);
  });
  chunk("IEND", 0, () => {});
  return out;
}
