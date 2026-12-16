/**
 * Image pipeline of the desktop app (Sharp / libvips). Every run starts from the original bytes:
 *
 *   decode → EXIF orientation → sRGB → resize in linear light → adaptive sharpening (only after a resize)
 *   → encode → (smart mode) decode the result and score it against the lossless processed image
 *
 * The settings in this file come from measurements with scripts/benchmark-images.ts; rerun it before changing them.
 */
import sharp from 'sharp'
import { sharpnessIndex, toPlanes, visualScore, type Planes, type RawRgb } from './quality.ts'
import { nativeQuality, targetScore } from '../../src/lib/qualityScale.ts'
import type { EncodeOptions } from '../../src/types/optimization.ts'

type LossyFormat = 'jpeg' | 'webp' | 'avif'

const GRAY = { r: 128, g: 128, b: 128 }
const clamp01 = (v: number): number => Math.max(0, Math.min(1, v))

/**
 * Unsharp parameters for an image that was just reduced by `ratio`, or null when sharpening would not help.
 * Strength fades in with the reduction and fades out when the result is already crisp or noisy (`sharpness`
 * from sharpnessIndex()). Flat areas are left alone (m1 0) and halos are capped (y2 bright, y3 dark).
 */
export function sharpenFor(ratio: number, sharpness: number): sharp.SharpenOptions | null {
  const strength = clamp01((ratio - 1) / 0.5) * clamp01((2 - sharpness) / 0.7)
  if (strength < 0.1) return null
  return { sigma: 0.5 + 0.2 * clamp01(ratio - 1.5), m1: 0, m2: strength, x1: 2, y2: 3, y3: 6 }
}

async function toRgb(image: sharp.Sharp): Promise<RawRgb> {
  // Transparent pixels are compared over mid grey: their hidden colour is free for the encoder to change.
  const { data, info } = await image.flatten({ background: GRAY }).toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
  if (info.channels !== 3) throw new Error(`Expected RGB, got ${info.channels} channels`)
  return { data, width: info.width, height: info.height }
}

export interface Prepared {
  /** A fresh Sharp instance of the processed image (oriented, resized, sharpened), ready for an encoder. */
  source: () => sharp.Sharp
  /** The processed image, lossless: what every encode is compared against. */
  reference: () => Promise<RawRgb>
  hasAlpha: boolean
  resizeRatio: number
  sharpened: sharp.SharpenOptions | null
}

/** Decode, orient, resize and sharpen once. Nothing lossy happens here. */
export async function prepare(input: Buffer, options: EncodeOptions): Promise<Prepared> {
  const metadata = await sharp(input, { failOn: 'none' }).metadata()
  const longest = Math.max(metadata.width ?? 0, metadata.height ?? 0)
  const max = options.maxWidthOrHeight
  const resizeRatio = max && longest > max ? longest / max : 1 // never enlarges
  const hasAlpha = Boolean(metadata.hasAlpha) && options.format !== 'jpeg'

  const decoded = (): sharp.Sharp => {
    const image = sharp(input, { failOn: 'none', sequentialRead: true }).rotate()
    return options.format === 'jpeg' && metadata.hasAlpha ? image.flatten({ background: '#ffffff' }) : image
  }
  const box: sharp.ResizeOptions = { width: max, height: max, fit: 'inside', withoutEnlargement: true, kernel: options.resizeKernel ?? 'lanczos3' }

  let resized = decoded
  if (resizeRatio > 1 && options.preserveExif) {
    // shortcut: Sharp only carries EXIF from the file it decodes, so with kept metadata the resize stays a
    // single pass in gamma space. Switch to the linear path below once EXIF can be re-attached to raw pixels.
    resized = () => decoded().resize(box)
  } else if (resizeRatio > 1) {
    // Linear light: averaging gamma-encoded pixels darkens fine high-contrast texture (pinstripes, denim).
    // Sharp returns black pixels when an embedded ICC profile meets a linear pipeline, so the profile is
    // applied first, into 16-bit sRGB, and the resize runs on that.
    const { data, info } = await decoded().toColourspace('rgb16').raw({ depth: 'ushort' }).toBuffer({ resolveWithObject: true })
    const srgb16 = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
    const raw = { width: info.width, height: info.height, channels: info.channels }
    resized = () => sharp(srgb16, { raw }).pipelineColourspace('scrgb').resize(box).toColourspace('srgb')
  }

  const sharpened = resizeRatio > 1 && options.sharpen !== false
    ? sharpenFor(resizeRatio, sharpnessIndex(await toRgb(resized())))
    : null
  const processed = (): sharp.Sharp => (sharpened ? resized().sharpen(sharpened) : resized())

  // Lossless output and kept metadata are encoded straight from the pipeline (EXIF survives).
  // Lossy output is encoded several times in smart / max-size mode, so decode and resize only once.
  const lossless = options.format === 'png' || (options.format === 'webp' && options.losslessWebP === true)
  if (lossless || options.preserveExif) {
    return {
      source: () => (options.preserveExif ? processed().withMetadata() : processed()),
      reference: () => toRgb(processed()),
      hasAlpha,
      resizeRatio,
      sharpened,
    }
  }
  const { data, info } = await processed().raw().toBuffer({ resolveWithObject: true })
  const raw = { width: info.width, height: info.height, channels: info.channels }
  return {
    source: () => sharp(data, { raw }),
    reference: () => toRgb(sharp(data, { raw })),
    hasAlpha,
    resizeRatio,
    sharpened,
  }
}

/** One lossy encode at the encoder's own quality number. */
export function encodeLossy(
  prepared: Prepared,
  format: LossyFormat,
  quality: number,
  settings: { progressive?: boolean; chroma?: '4:4:4' | '4:2:0'; fast?: boolean } = {}
): Promise<{ data: Buffer; info: sharp.OutputInfo }> {
  const image = prepared.source()
  switch (format) {
    case 'jpeg':
      // mozjpeg defaults (trellis, overshoot deringing, optimised scans) beat every variant we measured.
      image.jpeg({ quality, mozjpeg: true, progressive: settings.progressive ?? true, chromaSubsampling: settings.chroma ?? '4:2:0' })
      break
    case 'webp':
      // Lossy WebP is always 4:2:0; smartSubsample (sharp YUV) is the only mitigation the format offers.
      image.webp({
        quality,
        effort: 6,
        alphaQuality: 100,
        smartSubsample: true,
        smartDeblock: quality < 85,
        preset: prepared.hasAlpha ? 'picture' : 'photo',
      })
      break
    case 'avif':
      // 4:4:4 costs ~0.2 dB of luma at equal size and keeps the colour texture 4:2:0 loses.
      // Effort 4 is 2.8x faster than 6 for ~0.2 dB: used where smart mode encodes several times.
      image.avif({ quality, effort: settings.fast ? 4 : 6, chromaSubsampling: '4:4:4' })
      break
  }
  return image.toBuffer({ resolveWithObject: true })
}

type LossySettings = Parameters<typeof encodeLossy>[3]
type Encoded = { data: Buffer; info: sharp.OutputInfo }

/**
 * Smallest encoder quality in [low, high] whose decoded result reaches `target` (dB) against `reference`.
 * Bisection from `start`; null when even `high` falls short.
 */
export async function smartEncode(
  prepared: Prepared,
  reference: RawRgb | Planes,
  format: LossyFormat,
  target: number,
  start: number,
  settings: LossySettings = {},
  low = 1,
  high = 100
): Promise<(Encoded & { quality: number; score: number }) | null> {
  let best: (Encoded & { quality: number; score: number }) | null = null
  let probe = Math.max(low, Math.min(high, start))
  while (low <= high) {
    const candidate = await encodeLossy(prepared, format, probe, settings)
    const score = await visualScore(reference, await toRgb(sharp(candidate.data)))
    if (score >= target) {
      best = { ...candidate, quality: probe, score }
      high = probe - 1
    } else {
      low = probe + 1
    }
    probe = Math.floor((low + high) / 2)
  }
  return best
}

export interface EncodeReport {
  /** The encoder's own quality number that was used (undefined for lossless output). */
  nativeQuality?: number
  /** Visual score of the result in dB, when it was measured (smart mode). */
  score?: number
  chroma?: '4:4:4' | '4:2:0'
  resizeRatio: number
  sharpened: boolean
}

export async function encodeImage(
  input: Buffer,
  options: EncodeOptions
): Promise<{ data: Buffer; info: sharp.OutputInfo; report: EncodeReport }> {
  const prepared = await prepare(input, options)
  const report: EncodeReport = { resizeRatio: prepared.resizeRatio, sharpened: prepared.sharpened !== null }

  if (options.format === 'png') {
    // Lossless, as the UI promises: no palette quantisation.
    const result = await prepared.source()
      .png({ compressionLevel: options.pngCompressionLevel ?? 6, progressive: false, adaptiveFiltering: true })
      .toBuffer({ resolveWithObject: true })
    return { ...result, report }
  }
  if (options.format === 'webp' && options.losslessWebP) {
    const result = await prepared.source().webp({ lossless: true, quality: 100, effort: 6 }).toBuffer({ resolveWithObject: true })
    return { ...result, report }
  }

  const format: LossyFormat = options.format
  const slider = Math.max(1, Math.min(100, Math.round(options.quality * 100)))

  // JPEG chroma: which subsampling wins at equal size depends on the image and no cheap feature predicted it
  // in our tests, so smart mode encodes both and keeps the smaller; fixed quality uses 4:4:4 from 85 up.
  const chromaMode = options.chroma ?? 'auto'
  const chromaChoices: ('4:4:4' | '4:2:0' | undefined)[] =
    format !== 'jpeg' ? [undefined]
      : chromaMode !== 'auto' ? [chromaMode]
        : options.smart ? ['4:2:0', '4:4:4']
          : [slider >= 85 ? '4:4:4' : '4:2:0']
  let chroma = chromaChoices[0]
  const settingsFor = (c: typeof chroma): LossySettings => ({ progressive: options.progressiveJpeg, chroma: c, fast: options.smart === true })

  let quality = nativeQuality(format, slider)
  let result: Encoded | undefined

  if (options.smart) {
    // Search around the calibrated quality: easy images go lower (smaller file), hard ones higher.
    const low = Math.max(1, quality - 40), high = Math.min(100, quality + 20)
    const reference = toPlanes(await prepared.reference())
    const target = targetScore(slider)
    for (const choice of chromaChoices) {
      const found = await smartEncode(prepared, reference, format, target, quality, settingsFor(choice), low, high)
      if (found && (!result || found.data.byteLength < result.data.byteLength)) {
        result = found
        chroma = choice
        report.nativeQuality = found.quality
        report.score = found.score
      }
    }
    quality = report.nativeQuality ?? high // target out of reach: best effort at the top of the range
  }
  result ??= await encodeLossy(prepared, format, quality, settingsFor(chroma))
  report.chroma = format === 'avif' ? '4:4:4' : format === 'webp' ? '4:2:0' : chroma

  // Only an explicit size target lowers quality further (8 slider points per step, floor 35).
  const maxBytes = options.maxSizeMB ? Math.round(options.maxSizeMB * 1024 * 1024) : 0
  for (let s = slider - 8; maxBytes && result.data.byteLength > maxBytes && s >= 35; s -= 8) {
    const lower = nativeQuality(format, s)
    if (lower >= quality) continue
    const candidate = await encodeLossy(prepared, format, lower, settingsFor(chroma))
    if (candidate.data.byteLength < result.data.byteLength) {
      result = candidate
      quality = lower
      report.score = undefined
    }
  }

  report.nativeQuality = quality
  return { ...result, report }
}
