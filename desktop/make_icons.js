// NULL app icon: the N from the logo, white on a black rounded tile with a thin grey edge.
// renders every size from logo.png with exact area-average sampling (smooth at 16 px too),
// packs null_v2.ico (16-256) and writes the web icons. no dependencies.
// usage: node desktop/make_icons.js            (reads logo.png, writes null_v2.ico and icons/)
//        node desktop/make_icons.js <preview.png>   (also writes a sheet of every size, zoomed)
"use strict";
const fs = require("fs"), path = require("path"), zlib = require("zlib");

function decodePng(buf) {
  let p = 8, w, h, ct, bd, il; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString("ascii", p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; il = d[12]; }
    else if (type === "IDAT") idat.push(d);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  if (bd !== 8 || il !== 0 || ![0, 2, 4, 6].includes(ct)) throw new Error("unsupported png: bitdepth " + bd + " colortype " + ct + " interlace " + il);
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct], stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[o + x - bpp] : 0, b = y ? px[o - stride + x] : 0, c = (x >= bpp && y) ? px[o - stride + x - bpp] : 0;
      let v = src[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += (pa <= pb && pa <= pc) ? a : pb <= pc ? b : c; }
      px[o + x] = v & 255;
    }
  }
  // luminance 0..1 (the logo is white on black, so brightness = ink coverage)
  const lum = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const q = i * bpp;
    const L = bpp >= 3 ? 0.2126 * px[q] + 0.7152 * px[q + 1] + 0.0722 * px[q + 2] : px[q];
    const A = bpp === 4 ? px[q + 3] / 255 : bpp === 2 ? px[q + 1] / 255 : 1;
    lum[i] = (L / 255) * A;
  }
  return { w, h, lum };
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = b => { let c = -1; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const t = Buffer.from(type, "ascii"), len = Buffer.alloc(4), crc = Buffer.alloc(4);
  len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
}
function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// exact area average of the source over the destination pixel [x0,x1)x[y0,y1) in source coordinates
function boxSample(img, x0, y0, x1, y1) {
  let sum = 0, area = 0;
  for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
    const wy = Math.min(y1, sy + 1) - Math.max(y0, sy); if (wy <= 0) continue;
    for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
      const wx = Math.min(x1, sx + 1) - Math.max(x0, sx); if (wx <= 0) continue;
      const v = (sx >= 0 && sy >= 0 && sx < img.w && sy < img.h) ? img.lum[sy * img.w + sx] : 0;
      sum += v * wx * wy; area += wx * wy;
    }
  }
  return area ? sum / area : 0;
}


const ROOT = path.join(__dirname, "..");
const TILE = [0, 0, 0], EDGE = [0.24, 0.24, 0.24], GLYPH = [1, 1, 1];

// find the first letter (the N): the first run of lit columns inside the wordmark
function findN(img) {
  let y0 = img.h, y1 = -1, x0 = -1, x1 = -1;
  for (let x = 0; x < img.w && x1 < 0; x++) {
    let on = false;
    for (let y = 0; y < img.h; y++) if (img.lum[y * img.w + x] > 0.5) { on = true; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (on && x0 < 0) x0 = x;
    if (!on && x0 >= 0) x1 = x;
  }
  if (x0 < 0) throw new Error("no letter found in the logo");
  return { x0, y0, x1, y1: y1 + 1 };
}
// share of pixel (x,y) inside a rounded square of side S at (ox,oy) with corner radius r, 4x4 supersampled
function tileCov(S, x, y, r, ox = 0, oy = 0) {
  let c = 0;
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) {
    const px = x - ox + (i + 0.5) / 4, py = y - oy + (j + 0.5) / 4;
    if (px < 0 || py < 0 || px > S || py > S) continue;
    const dx = Math.max(r - px, 0, px - (S - r)), dy = Math.max(r - py, 0, py - (S - r));
    if (dx * dx + dy * dy <= r * r) c++;
  }
  return c / 16;
}
function render(img, N, S) {
  const fill = S <= 20 ? 0.68 : S <= 32 ? 0.64 : 0.6;          // the N's width as a share of the icon
  const bw = N.x1 - N.x0, bh = N.y1 - N.y0, k = S * fill / bw;
  const left = (S - bw * k) / 2, top = (S - bh * k) / 2;
  const r = S * 0.22, e = Math.max(1, S / 48);                // corner radius, edge width
  const out = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const a = tileCov(S, x, y, r), inner = tileCov(S - 2 * e, x, y, r - e, e, e);
    const g = Math.min(1, 1.08 * boxSample(img, N.x0 + (x - left) / k, N.y0 + (y - top) / k, N.x0 + (x + 1 - left) / k, N.y0 + (y + 1 - top) / k));
    const o = (y * S + x) * 4;
    for (let c = 0; c < 3; c++) {
      const base = EDGE[c] + (TILE[c] - EDGE[c]) * (a ? inner / a : 0);
      out[o + c] = Math.round(255 * (base + (GLYPH[c] - base) * g * (a ? inner / a : 0)));
    }
    out[o + 3] = Math.round(255 * a);
  }
  return out;
}
function packIco(frames) {   // [{ size, png }] -> .ico with PNG frames
  const head = Buffer.alloc(6 + 16 * frames.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(frames.length, 4);
  let offset = head.length;
  frames.forEach(({ size, png }, i) => {
    const o = 6 + 16 * i;
    head[o] = size >= 256 ? 0 : size; head[o + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(png.length, o + 8); head.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...frames.map(f => f.png)]);
}

const img = decodePng(fs.readFileSync(path.join(ROOT, "logo.png")));
const N = findN(img);
for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (x < N.x0 - 2 || x >= N.x1 + 2) img.lum[y * img.w + x] = 0;   // only the N
const px = {}, png = {};
for (const S of [16, 20, 24, 32, 40, 48, 64, 96, 128, 192, 256, 512]) { px[S] = render(img, N, S); png[S] = encodePng(S, S, px[S]); }
fs.writeFileSync(path.join(ROOT, "null_v2.ico"), packIco([16, 20, 24, 32, 40, 48, 64, 96, 128, 256].map(size => ({ size, png: png[size] }))));
fs.mkdirSync(path.join(ROOT, "icons"), { recursive: true });
for (const S of [32, 192, 256, 512]) fs.writeFileSync(path.join(ROOT, "icons", "null-" + S + ".png"), png[S]);
console.log("N at", JSON.stringify(N), "· null_v2.ico (16-256) and icons/ written");

if (process.argv[2]) {   // preview: real sizes on a taskbar-like background, then 16/24/32 zoomed 6x
  const BG = [28, 34, 44], show = [16, 20, 24, 32, 40, 48], Z = 6, pad = 14;
  const W = pad + show.reduce((a, s) => a + s + pad, 0) + [16, 24, 32].reduce((a, s) => a + s * Z + pad, 0), H = 32 * Z + 2 * pad;
  const sheet = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H; i++) { sheet[i * 4] = BG[0]; sheet[i * 4 + 1] = BG[1]; sheet[i * 4 + 2] = BG[2]; sheet[i * 4 + 3] = 255; }
  const blit = (S, ox, oy, z) => { for (let y = 0; y < S * z; y++) for (let x = 0; x < S * z; x++) {
    const q = (Math.floor(y / z) * S + Math.floor(x / z)) * 4, a = px[S][q + 3] / 255, d = ((oy + y) * W + ox + x) * 4;
    for (let c = 0; c < 3; c++) sheet[d + c] = Math.round(BG[c] * (1 - a) + px[S][q + c] * a);
  } };
  let ox = pad;
  for (const S of show) { blit(S, ox, pad, 1); ox += S + pad; }
  for (const S of [16, 24, 32]) { blit(S, ox, pad, Z); ox += S * Z + pad; }
  fs.writeFileSync(process.argv[2], encodePng(W, H, sheet));
}
