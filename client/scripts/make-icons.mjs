// Generates the app icons (PNG) with no image libraries: a white medical cross
// with a red centre on navy. Run: node scripts/make-icons.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
fs.mkdirSync(out, { recursive: true });

const NAVY = [30, 58, 95];
const WHITE = [255, 255, 255];
const RED = [180, 35, 24];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const b of buf) {
    c = (crc ^ b) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, shade) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const S = 4; // supersampling for smooth edges
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const c = shade((x + (sx + 0.5) / S) / size, (y + (sy + 0.5) / S) / size);
        if (c) { r += c[0] * c[3]; g += c[1] * c[3]; b += c[2] * c[3]; a += c[3]; }
      }
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = a ? Math.round(r / a) : 0; raw[o + 1] = a ? Math.round(g / a) : 0; raw[o + 2] = a ? Math.round(b / a) : 0;
      raw[o + 3] = Math.round((a / (S * S)) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// scale: how much of the icon the cross covers (maskable icons keep it inside the safe zone).
function cross(u, v, scale) {
  const cx = u - 0.5, cy = v - 0.5;
  const arm = 0.11 * scale, len = 0.3 * scale;
  const inCross = (Math.abs(cx) <= arm && Math.abs(cy) <= len) || (Math.abs(cy) <= arm && Math.abs(cx) <= len);
  const inDot = cx * cx + cy * cy <= (0.075 * scale) ** 2;
  return { inCross, inDot };
}
function roundedSquare(u, v, r) {
  const dx = Math.max(Math.abs(u - 0.5) - (0.5 - r), 0), dy = Math.max(Math.abs(v - 0.5) - (0.5 - r), 0);
  return dx * dx + dy * dy <= r * r;
}

const icon = (scale, rounded) => (u, v) => {
  if (rounded && !roundedSquare(u, v, 0.18)) return null;
  const { inCross, inDot } = cross(u, v, scale);
  return [...(inDot ? RED : inCross ? WHITE : NAVY), 1];
};
// Android status-bar badge: white shape on transparent (the OS tints it).
const badge = (u, v) => (cross(u, v, 1.5).inCross ? [...WHITE, 1] : null);

const files = {
  'icon-192.png': png(192, icon(1.2, true)),
  'icon-512.png': png(512, icon(1.2, true)),
  'maskable-512.png': png(512, icon(0.95, false)),
  'apple-touch-icon.png': png(180, icon(1.1, false)), // iOS rounds the corners itself
  'badge-72.png': png(72, badge),
};
for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(out, name), data);
console.log('Wrote', Object.keys(files).join(', '));
