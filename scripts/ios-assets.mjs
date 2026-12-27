// Builds the iOS home-screen icons and launch images from the app icons that
// already ship in public/. No packages: a small PNG reader and writer run on
// Node's built-in zlib. Run `node scripts/ios-assets.mjs` after changing art.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const publicDir = join(root, 'public')
const THEMES = ['midnight', 'cinema', 'teal', 'forest', 'sapphire', 'crimson']
const BACKGROUND = [12, 14, 20]

// [pixel width, pixel height] in portrait; landscape swaps them. Keep in step
// with IOS_STARTUP_SCREENS in src/views.js, which writes the link tags.
const STARTUP_SIZES = [
  [1320, 2868],
  [1290, 2796],
  [1284, 2778],
  [1206, 2622],
  [1179, 2556],
  [1170, 2532],
  [1242, 2688],
  [1125, 2436],
  [828, 1792],
  [750, 1334],
]

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  let bitDepth = 0
  let interlace = 0
  const chunks = []
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') chunks.push(data)
    else if (type === 'IEND') break
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported PNG layout')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`)
  const stride = width * channels
  const raw = inflateSync(Buffer.concat(chunks))
  const pixels = Buffer.alloc(stride * height)
  let prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const out = pixels.subarray(y * stride, (y + 1) * stride)
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? out[x - channels] : 0
      const up = prev[x]
      const upLeft = x >= channels ? prev[x - channels] : 0
      let value = line[x]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += (left + up) >> 1
      else if (filter === 4) value += paeth(left, up, upLeft)
      out[x] = value & 0xff
    }
    prev = out
  }
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    const source = i * channels
    const r = pixels[source]
    const g = channels >= 3 ? pixels[source + 1] : r
    const b = channels >= 3 ? pixels[source + 2] : r
    const a = channels === 4 ? pixels[source + 3] : channels === 2 ? pixels[source + 1] : 255
    data[i * 4] = r
    data[i * 4 + 1] = g
    data[i * 4 + 2] = b
    data[i * 4 + 3] = a
  }
  return { width, height, data }
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function encodePng(width, height, rgb, alpha = null) {
  const channels = alpha ? 4 : 3
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    row.set(rgb.subarray(y * width * 3, (y + 1) * width * 3).subarray(0, width * 3))
    if (alpha) {
      row.fill(255)
      for (let x = 0; x < width; x++) {
        row[x * 4] = rgb[(y * width + x) * 3]
        row[x * 4 + 1] = rgb[(y * width + x) * 3 + 1]
        row[x * 4 + 2] = rgb[(y * width + x) * 3 + 2]
        row[x * 4 + 3] = alpha[y * width + x]
      }
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = alpha ? 6 : 2
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// RGBA source -> RGBA image at the requested size with soft edges.
function resizeIcon(source, width, height) {
  const out = { width, height, data: Buffer.alloc(width * height * 4) }
  const sx = source.width / width
  const sy = source.height / height
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const fx = Math.max(0, Math.min(source.width - 1, (x + 0.5) * sx - 0.5))
      const fy = Math.max(0, Math.min(source.height - 1, (y + 0.5) * sy - 0.5))
      const x0 = Math.floor(fx)
      const y0 = Math.floor(fy)
      const x1 = Math.min(source.width - 1, x0 + 1)
      const y1 = Math.min(source.height - 1, y0 + 1)
      const tx = fx - x0
      const ty = fy - y0
      for (let c = 0; c < 4; c++) {
        const p00 = source.data[(y0 * source.width + x0) * 4 + c]
        const p10 = source.data[(y0 * source.width + x1) * 4 + c]
        const p01 = source.data[(y1 * source.width + x0) * 4 + c]
        const p11 = source.data[(y1 * source.width + x1) * 4 + c]
        const top = p00 + (p10 - p00) * tx
        const bottom = p01 + (p11 - p01) * tx
        out.data[(y * width + x) * 4 + c] = Math.round(top + (bottom - top) * ty)
      }
    }
  }
  return out
}

// Draw an RGBA icon centred on a solid background in RGB.
function compose(width, height, icon, iconSize) {
  const rgb = Buffer.alloc(width * height * 3)
  for (let i = 0; i < width * height; i++) {
    rgb[i * 3] = BACKGROUND[0]
    rgb[i * 3 + 1] = BACKGROUND[1]
    rgb[i * 3 + 2] = BACKGROUND[2]
  }
  const scaled = resizeIcon(icon, iconSize, iconSize)
  const left = Math.round((width - iconSize) / 2)
  const top = Math.round((height - iconSize) / 2)
  for (let y = 0; y < iconSize; y++) {
    for (let x = 0; x < iconSize; x++) {
      const source = (y * iconSize + x) * 4
      const alpha = scaled.data[source + 3] / 255
      if (!alpha) continue
      const target = ((top + y) * width + left + x) * 3
      for (let c = 0; c < 3; c++) {
        rgb[target + c] = Math.round(scaled.data[source + c] * alpha + rgb[target + c] * (1 - alpha))
      }
    }
  }
  return rgb
}

for (const theme of THEMES) {
  const icon = decodePng(readFileSync(join(publicDir, `favicon-${theme}.png`)))
  const small = resizeIcon(icon, 180, 180)
  const rgb = Buffer.alloc(180 * 180 * 3)
  const alpha = Buffer.alloc(180 * 180)
  for (let i = 0; i < 180 * 180; i++) {
    rgb[i * 3] = small.data[i * 4]
    rgb[i * 3 + 1] = small.data[i * 4 + 1]
    rgb[i * 3 + 2] = small.data[i * 4 + 2]
    alpha[i] = small.data[i * 4 + 3]
  }
  writeFileSync(join(publicDir, `apple-touch-icon-${theme}.png`), encodePng(180, 180, rgb, alpha))
}

const midnight = decodePng(readFileSync(join(publicDir, 'favicon-midnight.png')))
// Maskable icons keep their art inside the middle 80% circle that Android may
// show, so the square is filled and the mark is padded.
writeFileSync(join(publicDir, 'icon-maskable-512.png'), encodePng(512, 512, compose(512, 512, midnight, 360)))

for (const [w, h] of STARTUP_SIZES) {
  const portraitSize = Math.round(Math.min(w, h) * 0.3)
  writeFileSync(join(publicDir, `ios-startup-${w}x${h}.png`), encodePng(w, h, compose(w, h, midnight, portraitSize)))
  const landscapeSize = Math.round(Math.min(w, h) * 0.3)
  writeFileSync(join(publicDir, `ios-startup-${h}x${w}.png`), encodePng(h, w, compose(h, w, midnight, landscapeSize)))
}

console.log('Wrote 6 home-screen icons, 1 maskable icon and', STARTUP_SIZES.length * 2, 'launch images.')
