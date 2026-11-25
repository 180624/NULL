// crisp NULL icons from the 1920x1080 white-on-black wordmark, no dependencies.
// exact area-average downsampling, glyph top/bottom snapped to whole pixels, and a contrast
// curve at 16-32 px so thin strokes come out solid instead of faint grey lines.
// usage: node desktop/make_icons.js logo.png <outdir>   (then pack the 16-256 frames into null_v2.ico)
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

function bbox(img) {
  let x0 = img.w, y0 = img.h, x1 = -1, y1 = -1;
  for (let y = 0; y < img.h; y++) for (let x = 0; x < img.w; x++) if (img.lum[y * img.w + x] > 0.5) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

// taskbar sizes: the wordmark drawn on the pixel grid (like a hinted font), N wider than U and L as in the logo.
// spec: letter height H, stroke s, widths of N, U, L, gap between letters
const HINT = {
  16: { H: 5, s: 1, N: 4, U: 3, L: 3, g: 1 },
  20: { H: 5, s: 1, N: 5, U: 4, L: 3, g: 1 },
  24: { H: 6, s: 1, N: 6, U: 4, L: 4, g: 1 },
  32: { H: 7, s: 1, N: 8, U: 6, L: 5, g: 2 },
  40: { H: 8, s: 1, N: 10, U: 7, L: 6, g: 2 },
  48: { H: 9, s: 2, N: 12, U: 9, L: 8, g: 2 }
};
function hinted(S) {
  const p = HINT[S], { H, s } = p, grid = Array.from({ length: H }, () => new Float64Array(S));
  const total = p.N + p.U + 2 * p.L + 3 * p.g, x0 = Math.floor((S - total) / 2), y0 = Math.round((S - H) / 2);
  const put = (x, y, v = 1) => { if (y >= 0 && y < H && x >= 0 && x < S) grid[y][x] = Math.max(grid[y][x], v); };
  let x = x0;
  // N: two posts and a diagonal from the top of the left post to the bottom of the right one
  for (let y = 0; y < H; y++) for (let i = 0; i < s; i++) { put(x + i, y); put(x + p.N - 1 - i, y); }
  for (let y = 0; y < H; y++) {
    const t = H === 1 ? 0 : y / (H - 1), cx = s + t * (p.N - 2 * s - 1 + 1) - 0.5;
    for (let i = 0; i < s; i++) { const xx = cx + i - (s - 1) / 2; const fl = Math.floor(xx), fr = xx - fl;
      put(x + Math.round(xx), y); }
  }
  x += p.N + p.g;
  // U: two posts, a base, softened bottom corners
  for (let y = 0; y < H; y++) for (let i = 0; i < s; i++) { put(x + i, y); put(x + p.U - 1 - i, y); }
  for (let i = 0; i < s; i++) for (let xx = 0; xx < p.U; xx++) put(x + xx, H - 1 - i);
  if (H >= 5) { grid[H - 1][x] = 0.45; grid[H - 1][x + p.U - 1] = 0.45; }
  x += p.U + p.g;
  // L, L: a post and a foot
  for (let k = 0; k < 2; k++) {
    for (let y = 0; y < H; y++) for (let i = 0; i < s; i++) put(x + i, y);
    for (let i = 0; i < s; i++) for (let xx = 0; xx < p.L; xx++) put(x + xx, H - 1 - i);
    x += p.L + p.g;
  }
  const out = Buffer.alloc(S * S * 4);
  for (let yy = 0; yy < S; yy++) for (let xx = 0; xx < S; xx++) {
    const v = (yy >= y0 && yy < y0 + H) ? grid[yy - y0][xx] : 0, o = (yy * S + xx) * 4, c = Math.round(v * 255);
    out[o] = out[o + 1] = out[o + 2] = c; out[o + 3] = 255;
  }
  return out;
}

function render(img, bb, S) {
  if (HINT[S]) return hinted(S);
  const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0;
  // how much of the square the word spans: nearly edge to edge when tiny, more air when large
  const fill = S <= 24 ? 0.94 : S <= 32 ? 0.9 : S <= 64 ? 0.86 : 0.78;
  // snap the word's height to whole pixels so its top and bottom edges land on pixel boundaries
  const hPx = Math.max(2, Math.floor((S * fill) * bh / bw));
  const k = hPx / bh;                         // dest px per source px
  const top = Math.round((S - hPx) / 2);
  const left = (S - bw * k) / 2;              // horizontal centring may be fractional
  const small = S <= 32;
  const out = Buffer.alloc(S * S * 4);
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const sx0 = bb.x0 + (x - left) / k, sx1 = bb.x0 + (x + 1 - left) / k;
    const sy0 = bb.y0 + (y - top) / k, sy1 = bb.y0 + (y + 1 - top) / k;
    let v = boxSample(img, sx0, sy0, sx1, sy1);
    if (S <= 64) v = Math.min(1, Math.max(0, (v - 0.08) / (0.75 - 0.08)));   // levels: kill the grey fringe, make thin strokes solid
    const c = Math.round(v * 255), o = (y * S + x) * 4;
    out[o] = out[o + 1] = out[o + 2] = c; out[o + 3] = 255;
  }
  return out;
}

const [src, outDir] = process.argv.slice(2);
const img = decodePng(fs.readFileSync(src));
const bb = bbox(img);
console.log("source", img.w + "x" + img.h, "wordmark bbox", JSON.stringify(bb));
fs.mkdirSync(outDir, { recursive: true });
const SIZES = [16, 20, 24, 32, 40, 48, 64, 96, 128, 192, 256, 512];
const rendered = {};
for (const S of SIZES) {
  rendered[S] = render(img, bb, S);
  fs.writeFileSync(path.join(outDir, "null-" + S + ".png"), encodePng(S, S, rendered[S]));
}
// preview sheet: 16/24/32/48 blown up 8x with nearest neighbour, so every pixel can be inspected
const show = [16, 20, 24, 32, 40, 48], Z = 6, pad = 16;
const PW = show.reduce((a, s) => a + s * Z + pad, pad), PH = 48 * Z + 3 * pad + 48;
const sheet = Buffer.alloc(PW * PH * 4);
for (let i = 0; i < PW * PH; i++) { sheet[i * 4] = sheet[i * 4 + 1] = 40; sheet[i * 4 + 2] = 60; sheet[i * 4 + 3] = 255; }
let ox = pad;
for (const S of show) {
  for (let y = 0; y < S * Z; y++) for (let x = 0; x < S * Z; x++) {
    const s = ((Math.floor(y / Z) * S) + Math.floor(x / Z)) * 4, d = ((pad + y) * PW + ox + x) * 4;
    sheet[d] = rendered[S][s]; sheet[d + 1] = rendered[S][s + 1]; sheet[d + 2] = rendered[S][s + 2];
  }
  // and at real size underneath
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const s2 = (y * S + x) * 4, d = ((pad * 2 + 48 * Z + y) * PW + ox + x) * 4;
    sheet[d] = rendered[S][s2]; sheet[d + 1] = rendered[S][s2 + 1]; sheet[d + 2] = rendered[S][s2 + 2];
  }
  ox += S * Z + pad;
}
fs.writeFileSync(path.join(outDir, "preview.png"), encodePng(PW, PH, sheet));
console.log("wrote", SIZES.join(", "), "+ preview.png");
