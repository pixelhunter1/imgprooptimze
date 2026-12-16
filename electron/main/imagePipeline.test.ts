// @vitest-environment node
import { describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { encodeImage, sharpenFor } from './imagePipeline.ts'
import { visualScore, type RawRgb } from './quality.ts'
import { nativeQuality, targetScore } from '../../src/lib/qualityScale.ts'

// Deterministic test images, built in memory.
function image(width: number, height: number, pixel: (x: number, y: number) => [number, number, number]): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 3)
  return sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer()
}
let seed = 1
const noise = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296 - 0.5) * 2
/** Low-contrast grain on a skin tone: the texture encoders smooth away first. */
const skin = (size = 384): Promise<Buffer> => { seed = 1; return image(size, size, () => { const n = noise() * 9; return [226 + n, 178 + n, 150 + n] }) }
/** A flat card with a block of fine detail in one corner: a product with a label on a plain background. */
const product = (size = 384): Promise<Buffer> => image(size, size, (x, y) => (x < 96 && y < 96 && (x >> 1) % 2 === (y >> 1) % 2 ? [20, 20, 20] : [245, 245, 245]))
const rgb = async (buffer: Buffer): Promise<RawRgb> => {
  const { data, info } = await sharp(buffer).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  return { data, width: info.width, height: info.height }
}

describe('visualScore', () => {
  it('is maximal for identical images and falls as detail is smoothed away', async () => {
    const original = await skin()
    const soft = await sharp(original).blur(0.6).png().toBuffer()
    const softer = await sharp(original).blur(1.5).png().toBuffer()
    const ref = await rgb(original)
    expect(await visualScore(ref, ref)).toBe(60)
    expect(await visualScore(ref, await rgb(soft))).toBeGreaterThan(await visualScore(ref, await rgb(softer)))
  })

  it('does not let a flat background hide destroyed detail', async () => {
    // 94% of this image is untouched flat background; only the label is blurred. A plain average would call it fine.
    const original = await product()
    const label = await sharp(original).extract({ left: 0, top: 0, width: 96, height: 96 }).blur(2).toBuffer()
    const damaged = await sharp(original).composite([{ input: label, left: 0, top: 0 }]).png().toBuffer()
    expect(await visualScore(await rgb(original), await rgb(damaged))).toBeLessThan(targetScore(50))
  })
})

describe('quality scale', () => {
  it('rises with the slider in every format and stays in the encoder range', () => {
    for (const format of ['jpeg', 'webp', 'avif'] as const) {
      let previous = 0
      for (let slider = 10; slider <= 100; slider += 5) {
        const q = nativeQuality(format, slider)
        expect(q).toBeGreaterThanOrEqual(previous)
        expect(q).toBeLessThanOrEqual(100)
        previous = q
      }
    }
    expect(targetScore(90)).toBeGreaterThan(targetScore(70))
  })
})

describe('encodeImage', () => {
  it('has no cliff in the WebP slider (85%+ used to switch to near-lossless, many times larger)', async () => {
    const input = await skin()
    const sizes: number[] = []
    for (const quality of [0.7, 0.8, 0.9, 1]) sizes.push((await encodeImage(input, { format: 'webp', quality })).data.byteLength)
    for (let i = 1; i < sizes.length; i++) {
      expect(sizes[i]).toBeGreaterThanOrEqual(sizes[i - 1])
      expect(sizes[i]).toBeLessThan(sizes[i - 1] * 3)
    }
  })

  it('never enlarges, keeps the aspect ratio, and applies the EXIF orientation', async () => {
    const landscape = await image(400, 200, (x) => [x % 256, 100, 100])
    expect((await encodeImage(landscape, { format: 'jpeg', quality: 0.8, maxWidthOrHeight: 1000 })).info).toMatchObject({ width: 400, height: 200 })
    expect((await encodeImage(landscape, { format: 'jpeg', quality: 0.8, maxWidthOrHeight: 100 })).info).toMatchObject({ width: 100, height: 50 })
    const rotated = await sharp(landscape).jpeg().withMetadata({ orientation: 6 }).toBuffer() // stored sideways
    expect((await encodeImage(rotated, { format: 'webp', quality: 0.8 })).info).toMatchObject({ width: 200, height: 400 })
  })

  it('resizes in linear light: fine black/white stripes keep their brightness', async () => {
    // 1 px white / 2 px black. Averaged as light that is sRGB ~150; averaging the encoded values gives ~85.
    const stripes = await image(600, 600, (x) => (x % 3 === 0 ? [255, 255, 255] : [0, 0, 0]))
    const out = await encodeImage(stripes, { format: 'png', quality: 1, maxWidthOrHeight: 100, sharpen: false })
    const { channels } = await sharp(out.data).stats()
    expect(channels[0].mean).toBeGreaterThan(135)
    expect(channels[0].mean).toBeLessThan(165)
  })

  it('resizes images that carry an ICC profile (Display P3 came out black in a linear pipeline)', async () => {
    const flat = await image(400, 400, () => [200, 60, 40])
    const p3 = await sharp(flat).withIccProfile('p3').png().toBuffer()
    expect((await sharp(p3).metadata()).icc).toBeDefined()
    const out = await encodeImage(p3, { format: 'png', quality: 1, maxWidthOrHeight: 100 })
    const { channels } = await sharp(out.data).stats()
    // Back in sRGB the colour is the one we started from.
    expect(Math.abs(channels[0].mean - 200)).toBeLessThan(4)
    expect(Math.abs(channels[1].mean - 60)).toBeLessThan(4)
    expect(Math.abs(channels[2].mean - 40)).toBeLessThan(4)
  })

  it('keeps transparency in WebP and flattens it on white in JPEG', async () => {
    const cutout = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 200, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()
    expect((await sharp((await encodeImage(cutout, { format: 'webp', quality: 0.8 })).data).metadata()).hasAlpha).toBe(true)
    const jpeg = await sharp((await encodeImage(cutout, { format: 'jpeg', quality: 0.9 })).data).stats()
    expect(jpeg.channels.every(c => c.mean > 250)).toBe(true)
  })

  it('keeps EXIF only when asked', async () => {
    const withExif = await sharp(await skin(64)).jpeg().withExif({ IFD0: { Copyright: 'Test' } }).toBuffer()
    expect((await sharp((await encodeImage(withExif, { format: 'jpeg', quality: 0.8, preserveExif: true })).data).metadata()).exif).toBeDefined()
    expect((await sharp((await encodeImage(withExif, { format: 'jpeg', quality: 0.8 })).data).metadata()).exif).toBeUndefined()
    const resized = await encodeImage(withExif, { format: 'jpeg', quality: 0.8, preserveExif: true, maxWidthOrHeight: 32 })
    expect(resized.info.width).toBe(32)
    expect((await sharp(resized.data).metadata()).exif).toBeDefined()
  })

  it('respects a size limit by lowering quality', async () => {
    const input = await skin()
    const free = await encodeImage(input, { format: 'jpeg', quality: 0.9 })
    const limited = await encodeImage(input, { format: 'jpeg', quality: 0.9, maxSizeMB: (free.data.byteLength * 0.6) / 1024 / 1024 })
    expect(limited.data.byteLength).toBeLessThan(free.data.byteLength)
  })
})

describe('smart compression', () => {
  it('reaches the target on each image, spending more on texture than on a flat product shot', async () => {
    const target = targetScore(80)
    const textured = await encodeImage(await skin(), { format: 'webp', quality: 0.8, smart: true })
    const flat = await encodeImage(await product(), { format: 'webp', quality: 0.8, smart: true })
    expect(textured.report.score).toBeGreaterThanOrEqual(target)
    expect(flat.report.score).toBeGreaterThanOrEqual(target)
    expect(textured.report.nativeQuality!).toBeGreaterThan(flat.report.nativeQuality!)
  })
})

describe('adaptive sharpening', () => {
  it('does nothing without a reduction or when the result is already crisp', () => {
    expect(sharpenFor(1, 1.2)).toBeNull()
    expect(sharpenFor(3, 2.5)).toBeNull()
    expect(sharpenFor(2.5, 1.2)).toMatchObject({ m1: 0 }) // flat areas untouched: no noise amplification
  })

  it('adds no visible halo to a hard edge and can be switched off', async () => {
    const edge = await image(800, 400, (x) => (x < 403 ? [64, 64, 64] : [192, 192, 192]))
    const options = { format: 'png', quality: 1, maxWidthOrHeight: 320, resizeKernel: 'mitchell' } as const
    const sharpened = await sharp((await encodeImage(edge, options)).data).stats()
    // Mitchell does not ring, so anything beyond the two flat levels would come from the sharpening.
    expect(sharpened.channels[0].max).toBeLessThanOrEqual(192 + 4)
    expect(sharpened.channels[0].min).toBeGreaterThanOrEqual(64 - 8)
    expect((await encodeImage(edge, { ...options, sharpen: false })).report.sharpened).toBe(false)
  })
})
