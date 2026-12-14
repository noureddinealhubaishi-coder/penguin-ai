#!/usr/bin/env node
// Generates the desktop icon set from code. No binary asset is committed by hand.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'apps', 'desktop', 'src-tauri', 'icons');
mkdirSync(outDir, { recursive: true });

const COLORS = {
  background: [11, 28, 44, 255],
  body: [16, 36, 54, 255],
  belly: [238, 245, 249, 255],
  beak: [245, 158, 66, 255],
  eye: [8, 18, 28, 255],
};

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return c >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size, pixels) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rows = [];
  for (let y = 0; y < size; y += 1) {
    rows.push(Buffer.from([0]));
    rows.push(Buffer.from(pixels.subarray(y * size * 4, (y + 1) * size * 4)));
  }
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function blob(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx;
  const dy = (y - cy) / ry;
  return dx * dx + dy * dy <= 1;
}

function insideRoundedTile(x, y) {
  const min = 0.03;
  const max = 0.97;
  const radius = 0.2;
  if (x < min || x > max || y < min || y > max) {
    return false;
  }
  const cx = Math.min(Math.max(x, min + radius), max - radius);
  const cy = Math.min(Math.max(y, min + radius), max - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function shade(x, y) {
  if (!insideRoundedTile(x, y)) {
    return [0, 0, 0, 0];
  }
  const body = blob(x, y, 0.5, 0.55, 0.33, 0.39);
  const head = blob(x, y, 0.5, 0.38, 0.22, 0.2);
  const belly = blob(x, y, 0.5, 0.63, 0.21, 0.27);
  const face = blob(x, y, 0.5, 0.45, 0.15, 0.14);
  if (blob(x, y, 0.42, 0.36, 0.032, 0.036) || blob(x, y, 0.58, 0.36, 0.032, 0.036)) {
    return COLORS.eye;
  }
  if (y > 0.44 && y < 0.5 && Math.abs(x - 0.5) < 0.055 - (y - 0.44) * 0.4) {
    return COLORS.beak;
  }
  if (belly || face) {
    return COLORS.belly;
  }
  if (body || head) {
    return COLORS.body;
  }
  return COLORS.background;
}

function render(size, samples = 3) {
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        for (let sx = 0; sx < samples; sx += 1) {
          const color = shade((x + (sx + 0.5) / samples) / size, (y + (sy + 0.5) / samples) / size);
          r += color[0] * color[3];
          g += color[1] * color[3];
          b += color[2] * color[3];
          a += color[3];
        }
      }
      const count = samples * samples;
      const alpha = a / count;
      const offset = (y * size + x) * 4;
      if (alpha === 0) {
        pixels[offset + 3] = 0;
      } else {
        pixels[offset] = Math.round(r / a);
        pixels[offset + 1] = Math.round(g / a);
        pixels[offset + 2] = Math.round(b / a);
        pixels[offset + 3] = Math.round(alpha);
      }
    }
  }
  return encodePng(size, pixels);
}

function buildIco(png256) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0; // 256 px
  entry[1] = 0;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(png256.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, png256]);
}

const sizes = [
  ['32x32.png', 32],
  ['128x128.png', 128],
  ['128x128@2x.png', 256],
  ['icon.png', 512],
];

for (const [name, size] of sizes) {
  writeFileSync(join(outDir, name), render(size));
  console.log(`wrote ${name} (${size}x${size})`);
}

const png256 = render(256);
writeFileSync(join(outDir, 'icon.ico'), buildIco(png256));
console.log('wrote icon.ico (256x256 PNG payload)');
