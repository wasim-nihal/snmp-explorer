#!/usr/bin/env node
/**
 * Generates images/icon.png (128x128) with no external assets:
 * a network graph (manager node linked to agent nodes) on a dark
 * rounded square, drawn pixel-by-pixel and encoded as PNG via zlib.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = 128;
const pixels = Buffer.alloc(SIZE * SIZE * 4);

function setPixel(x, y, [r, g, b, a]) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) return;
  const i = (y * SIZE + x) * 4;
  // simple alpha-over
  const alpha = a / 255;
  pixels[i] = Math.round(r * alpha + pixels[i] * (1 - alpha));
  pixels[i + 1] = Math.round(g * alpha + pixels[i + 1] * (1 - alpha));
  pixels[i + 2] = Math.round(b * alpha + pixels[i + 2] * (1 - alpha));
  pixels[i + 3] = Math.max(pixels[i + 3], a);
}

function fillRoundedRect(x0, y0, x1, y1, radius, colorAt) {
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const dx = Math.max(x0 + radius - x, 0, x - (x1 - radius - 1));
      const dy = Math.max(y0 + radius - y, 0, y - (y1 - radius - 1));
      if (dx * dx + dy * dy <= radius * radius) setPixel(x, y, colorAt(x, y));
    }
  }
}

function drawLine(x0, y0, x1, y1, width, color) {
  const steps = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2);
  for (let s = 0; s <= steps; s++) {
    const x = x0 + ((x1 - x0) * s) / steps;
    const y = y0 + ((y1 - y0) * s) / steps;
    for (let dy = -width; dy <= width; dy++) {
      for (let dx = -width; dx <= width; dx++) {
        if (dx * dx + dy * dy <= width * width) setPixel(Math.round(x + dx), Math.round(y + dy), color);
      }
    }
  }
}

function drawCircle(cx, cy, r, color) {
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) setPixel(x, y, color);
    }
  }
}

// Background: vertical gradient deep blue -> teal, rounded corners.
fillRoundedRect(2, 2, SIZE - 2, SIZE - 2, 22, (x, y) => {
  const t = y / SIZE;
  return [Math.round(13 + 10 * t), Math.round(33 + 60 * t), Math.round(66 + 60 * t), 255];
});

// Graph: manager at top-centre, three agents below.
const manager = [64, 34];
const agents = [[28, 92], [64, 100], [100, 92]];
const link = [120, 200, 255, 200];
for (const a of agents) drawLine(manager[0], manager[1], a[0], a[1], 2, link);
drawLine(agents[0][0], agents[0][1], agents[1][0], agents[1][1], 2, link);
drawLine(agents[1][0], agents[1][1], agents[2][0], agents[2][1], 2, link);

// Nodes with white ring.
for (const [x, y] of agents) {
  drawCircle(x, y, 13, [255, 255, 255, 255]);
  drawCircle(x, y, 10, [45, 160, 220, 255]);
  drawCircle(x - 3, y - 3, 3, [180, 230, 255, 255]);
}
drawCircle(manager[0], manager[1], 16, [255, 255, 255, 255]);
drawCircle(manager[0], manager[1], 13, [255, 170, 40, 255]);
drawCircle(manager[0] - 4, manager[1] - 4, 4, [255, 225, 170, 255]);

// ---- PNG encoding -----------------------------------------------------------
const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  raw[y * (SIZE * 4 + 1)] = 0; // filter: none
  pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const out = path.join(__dirname, '..', 'images', 'icon.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`Wrote ${out} (${png.length} bytes, ${SIZE}x${SIZE})`);
