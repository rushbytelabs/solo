#!/usr/bin/env node
/**
 * Build the full 7-size Inno Setup small-wizard image set from the SOLO logo.
 *
 * Inno Setup 6.6+ picks the best match from up to seven square images for DPI
 * 100%-250%: 58, 77, 97, 116, 124, 143, 159 px. The source is build/icon.png
 * (the same SOLO mark used everywhere else); each variant is box-filtered down,
 * composited on the wizard page colour and written as a 24-bit BMP.
 *
 * No third-party dependencies: a small PNG reader (RGBA/RGB, 8-bit), an
 * area-average resampler and a BMP writer are enough.
 *
 * Usage: node scripts/complete-wizard-small.mjs [--project <repo>]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..");
const SIZES = [58, 77, 97, 116, 124, 143, 159];
// Inno's wizard pages are white; the logo tile sits on a matching base with a
// small margin so its rounded corners read cleanly in the top-right corner.
const PAGE = { r: 0xf6, g: 0xf6, b: 0xf9 };

function parseArgs(argv) {
  let project = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--project" && argv[i + 1]) project = path.resolve(argv[++i]);
  }
  return { project };
}

/** Decode an 8-bit RGB or RGBA PNG into { width, height, data: RGBA bytes }. */
function decodePng(buf) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(signature)) throw new Error("not a PNG file");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const body = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      colorType = body[9];
      if (depth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(`unsupported PNG (depth ${depth}, color type ${colorType})`);
      }
      if (body[12] !== 0) throw new Error("interlaced PNG is not supported");
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
  }
  if (!width || !height) throw new Error("PNG has no IHDR");
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = value & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const src = x * channels;
      const dst = (y * width + x) * 4;
      pixels[dst] = line[src];
      pixels[dst + 1] = line[src + 1];
      pixels[dst + 2] = line[src + 2];
      pixels[dst + 3] = channels === 4 ? line[src + 3] : 255;
    }
    prev = line;
  }
  return { width, height, data: pixels };
}

/** Downscale with a box (area-average) filter in premultiplied alpha, then composite on PAGE. */
function renderVariant(logo, inner, canvasSize) {
  const scale = logo.width / inner;
  const offset = Math.floor((canvasSize - inner) / 2);
  const out = Buffer.alloc(canvasSize * canvasSize * 4);
  // Fill page colour.
  for (let i = 0; i < canvasSize * canvasSize; i++) {
    out[i * 4] = PAGE.r;
    out[i * 4 + 1] = PAGE.g;
    out[i * 4 + 2] = PAGE.b;
    out[i * 4 + 3] = 255;
  }
  for (let dy = 0; dy < inner; dy++) {
    const sy0 = dy * scale;
    const sy1 = Math.min(logo.height, (dy + 1) * scale);
    for (let dx = 0; dx < inner; dx++) {
      const sx0 = dx * scale;
      const sx1 = Math.min(logo.width, (dx + 1) * scale);
      let r = 0, g = 0, b = 0, a = 0, weight = 0;
      const y0 = Math.floor(sy0), y1 = Math.ceil(sy1);
      const x0 = Math.floor(sx0), x1 = Math.ceil(sx1);
      for (let y = y0; y < y1; y++) {
        const wy = Math.min(y + 1, sy1) - Math.max(y, sy0);
        if (wy <= 0) continue;
        for (let x = x0; x < x1; x++) {
          const wx = Math.min(x + 1, sx1) - Math.max(x, sx0);
          if (wx <= 0) continue;
          const w = wx * wy;
          const i = (y * logo.width + x) * 4;
          const alpha = logo.data[i + 3] / 255;
          r += logo.data[i] * alpha * w;
          g += logo.data[i + 1] * alpha * w;
          b += logo.data[i + 2] * alpha * w;
          a += alpha * w;
          weight += w;
        }
      }
      const alpha = weight ? a / weight : 0;
      const tr = weight ? r / weight : 0;
      const tg = weight ? g / weight : 0;
      const tb = weight ? b / weight : 0;
      const dst = ((offset + dy) * canvasSize + (offset + dx)) * 4;
      out[dst] = Math.round(tr + PAGE.r * (1 - alpha));
      out[dst + 1] = Math.round(tg + PAGE.g * (1 - alpha));
      out[dst + 2] = Math.round(tb + PAGE.b * (1 - alpha));
    }
  }
  return out;
}

/** Write a 24-bit bottom-up BMP with 4-byte row padding. */
function encodeBmp(pixels, size) {
  const rowSize = (size * 3 + 3) & ~3;
  const pixelBytes = rowSize * size;
  const out = Buffer.alloc(54 + pixelBytes);
  out.write("BM", 0, "ascii");
  out.writeUInt32LE(54 + pixelBytes, 2);
  out.writeUInt32LE(54, 10);
  out.writeUInt32LE(40, 14);
  out.writeInt32LE(size, 18);
  out.writeInt32LE(size, 22);
  out.writeUInt16LE(1, 26);
  out.writeUInt16LE(24, 28);
  out.writeUInt32LE(pixelBytes, 34);
  out.writeUInt32LE(2835, 38);
  out.writeUInt32LE(2835, 42);
  for (let y = 0; y < size; y++) {
    const srcY = size - 1 - y;
    const row = 54 + y * rowSize;
    for (let x = 0; x < size; x++) {
      const i = (srcY * size + x) * 4;
      out[row + x * 3] = pixels[i + 2];
      out[row + x * 3 + 1] = pixels[i + 1];
      out[row + x * 3 + 2] = pixels[i];
    }
  }
  return out;
}

function verifyBmp(buf, size) {
  if (buf.toString("ascii", 0, 2) !== "BM") throw new Error("missing BM signature");
  if (buf.readInt32LE(18) !== size || buf.readInt32LE(22) !== size) throw new Error("wrong dimensions");
  if (buf.readUInt16LE(28) !== 24) throw new Error("not a 24-bit BMP");
  const expected = 54 + (((size * 3 + 3) & ~3) * size);
  if (buf.length !== expected) throw new Error(`unexpected size ${buf.length} (want ${expected})`);
  return { bpp: 24, bytes: buf.length };
}

function main() {
  const { project } = parseArgs(process.argv.slice(2));
  const build = path.join(project, "build");
  const source = path.join(build, "icon.png");
  if (!existsSync(source)) {
    console.error(`complete-wizard-small: missing ${source}`);
    process.exit(1);
  }
  const logo = decodePng(readFileSync(source));
  mkdirSync(build, { recursive: true });
  for (const name of readdirSync(build)) {
    if (/^wizard-small-.*\.bmp$/i.test(name)) unlinkSync(path.join(build, name));
  }
  for (const size of SIZES) {
    const inner = Math.max(1, Math.round(size * 0.84));
    const pixels = renderVariant(logo, inner, size);
    const bmp = encodeBmp(pixels, size);
    const info = verifyBmp(bmp, size);
    const out = path.join(build, `wizard-small-${size}.bmp`);
    writeFileSync(out, bmp);
    console.log(`wrote build/${path.basename(out)} ${size}x${size} ${info.bpp}-bit`);
  }
  console.log(`complete-wizard-small: ${SIZES.length} images from build/icon.png (${logo.width}x${logo.height})`);
}

main();
